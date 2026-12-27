import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError, type CollabBody, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import { PREVIEW_SHARE_ID_RE, SHARE_BODY_MAX, TERMINAL_SHARE_ID_RE, shareRouteBodies, type CollabShareCode, type ShareOp } from '../../../shared/collab/share.js';
import { collabPorts } from '../projects/ports.js';
import type { CollabService } from '../service.js';
import { attachShares, feedTerminal } from './notify.js';

/**
 * Offered terminals and previews (package 6B), registered by the collaboration module beside the others, only while the
 * module is on (off, each answers 404 MODULE_OFF from the module registry). All under /api/collab/projects/:id:
 *
 *   GET  terminals                       the offered terminals this person may see, with this device's part in each
 *   POST terminals                       offer one of this PC's live Terminal sessions ({ terminalId: its local id, label })
 *   POST terminals/:tid/grants           the owner sets one person's access: none, read (watch) or input (watch and type)
 *   POST terminals/:tid/control          a grantee with input takes input control, or whoever holds it gives it up
 *   POST terminals/:tid/reclaim          the owner takes input control back (at once on the PC that runs it)
 *   POST terminals/:tid/stop             the owner stops offering it (the session itself goes on in the Terminal panel)
 *   POST terminals/:tid/watch            this device starts or stops watching it ({ on })
 *   GET  terminals/:tid/output?after=    what this device holds of its output after an offset this route gave
 *   POST terminals/:tid/input            keys typed by this person ({ data })
 *   GET  terminals/:tid/attribution      on the PC that runs it: who typed, when and how much (never what)
 *   GET  previews                        the offered previews this person may see
 *   POST previews                        offer a running local service by its port ({ port, label })
 *   POST previews/:pid/grants            the owner sets whether one person may interact with it
 *   POST previews/:pid/stop              the owner stops offering it
 *   POST previews/:pid/open              this PC opens its loopback port for that preview (answers { port, url })
 *   POST previews/:pid/close             and closes it
 *   GET  compute                         whom this person lets use their computers, what runs for them, and what others share
 *   POST compute/people                  the owner lets one person use named computers for named jobs (no job: takes it away)
 *   POST compute/work/:wid/stop          the owner stops one job that runs for someone
 *
 * Reads need the page key, as every read. Every change needs the page key (checked before any route runs), this start's
 * approval token and the app's own Origin, checked before the body is read; no body above SHARE_BODY_MAX is read (413).
 *
 * The remote door: reads, and watching (a read subscription: nothing is recorded in the project, nothing is granted, and
 * the host checks the grant exactly as from the PC). Offering, granting, input control, typing, stopping and opening a
 * preview's loopback port answer 403 through the door: they decide what other people may reach on this PC, or act in
 * one of its sessions, and a preview's port is on the PC where the door's device cannot use it anyway.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Sharing computers, and offering, granting, typing into and opening shared terminals and previews, happen only in Lattice Aspect on the PC.';
const BASE = '/collab/projects/:id';

/** The changes a paired device may make through the remote door: watching an offered terminal, nothing else. */
export const SHARE_DOOR_ALLOWED: ReadonlySet<string> = new Set([`POST ${BASE}/terminals/:tid/watch`]);

export class ShareRouteError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 502 | 503 | 504;
  constructor(message: string, code: string, status: ShareRouteError['status']) {
    super(message);
    this.name = 'ShareRouteError';
    this.code = code;
    this.status = status;
  }
}

const REFUSAL: Record<CollabShareCode, [string, ShareRouteError['status']]> = {
  'no-identity': ['IDENTITY_NEEDED', 409], 'not-open': ['NOT_OPEN', 409], 'not-joined': ['NOT_JOINED', 409], 'access-removed': ['ACCESS_REMOVED', 409],
  'not-found': ['NOT_FOUND', 404], 'not-allowed': ['NOT_ALLOWED', 403], invalid: ['BAD_REQUEST', 400], limit: ['LIMIT', 429], 'read-only': ['READ_ONLY', 403],
  'key-reused': ['KEY_REUSED', 409], 'in-doubt': ['IN_DOUBT', 409], unreachable: ['UNREACHABLE', 409], failed: ['ENGINE_FAILED', 502],
};
/** The host's refusal of a change. A share this person cannot see is answered as one that does not exist. */
const REJECTED: Record<string, [string, ShareRouteError['status'], string]> = {
  'not-allowed': ['NOT_ALLOWED', 403, 'The host did not allow this.'],
  'unknown-resource': ['NOT_FOUND', 404, 'There is no such thing you can see.'],
  'unknown-member': ['NOT_FOUND', 404, 'That person is not a member of this project.'],
  'no-change': ['NO_CHANGE', 409, 'It is already that way.'],
  'invalid-payload': ['BAD_REQUEST', 400, 'The host found the details not valid.'],
  limit: ['LIMIT', 429, 'The project holds as many of these as it may.'],
};

function answer(c: Context, error: unknown) {
  if (error instanceof ShareRouteError) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Try again with the same request key.', code: 'ENGINE_TIMEOUT' }, 504);
    if (error.code === 'BAD_REQUEST') return c.json({ error: 'The engine found the request not valid.', code: 'BAD_REQUEST' }, 400);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const param = (c: Context, name: string, re: RegExp, what: string): string => {
  const v = c.req.param(name) ?? '';
  if (!re.test(v)) throw new ShareRouteError(`That is not ${what}.`, 'BAD_REQUEST', 400);
  return v;
};
const projectOf = (c: Context) => param(c, 'id', SHARED_PROJECT_ID_RE, 'a shared project\'s id') as CollabBody<'share.list'>['projectId'];
const terminalOf = (c: Context) => param(c, 'tid', TERMINAL_SHARE_ID_RE, 'an offered terminal\'s id');
const previewOf = (c: Context) => param(c, 'pid', PREVIEW_SHARE_ID_RE, 'an offered preview\'s id');

/** One request about something offered; the engine's refusal is thrown as the answer it becomes. */
export async function askShare<O extends ShareOp>(s: CollabService, op: O, b: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> {
  const r = await s.supervisor.request(op as CollabOp & O, b) as { ok?: boolean; code?: CollabShareCode; message?: string };
  if (r.ok === false) {
    const [code, status] = REFUSAL[r.code ?? 'failed'] ?? REFUSAL.failed;
    throw new ShareRouteError(r.message || 'The engine could not do that.', code, status);
  }
  return r as Extract<CollabResult<O>, { ok: true }>;
}
/** A change the project's host did not accept, thrown the same way. */
export function accepted<T extends { durability: string; code: string | null }>(r: T): T {
  if (r.durability !== 'rejected') return r;
  const [code, status, text] = REJECTED[r.code ?? ''] ?? ['REJECTED', 409, 'The host did not accept this.'];
  throw new ShareRouteError(text, code, status);
}

export function registerShareRoutes(api: Hono, ctx: AppContext): void {
  const service = (): CollabService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    attachShares(ctx);
    return ctx.collab;
  };
  const ask = askShare, changed = accepted;

  const limit = bodyLimit({ maxSize: SHARE_BODY_MAX, onError: (c) => c.json({ error: `A request here is at most ${SHARE_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const read = (route: string, fn: (s: CollabService, c: Context) => unknown) => api.get(`${BASE}${route}`, async (c) => {
    try { return c.json(await fn(service(), c)); } catch (error) { return answer(c, error); }
  });
  const post = (route: string, fn: (s: CollabService, c: Context) => unknown) => {
    const path = `${BASE}${route}`;
    api.post(path, limit, async (c) => {
      try {
        const s = service();
        if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
        if (c.get('listener')?.door && !SHARE_DOOR_ALLOWED.has(`POST ${path}`)) throw coded(DOOR_TEXT, 'FORBIDDEN');
        return c.json(await fn(s, c));
      } catch (error) {
        return answer(c, error);
      }
    });
  };

  // ---------------------------------------------------------------- terminals
  read('/terminals', async (s, c) => ({ terminals: (await ask(s, 'share.list', { projectId: projectOf(c) })).terminals }));
  post('/terminals', async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, shareRouteBodies.terminalOffer);
    const local = ctx.terminals.get(b.terminalId);
    // only a session of this PC's Terminal panel that is running now; a project role or a path never selects one
    if (!local?.live) throw new ShareRouteError('That Terminal session is not running on this PC.', 'NOT_FOUND', 404);
    const r = changed(await ask(s, 'share.terminal.offer', { projectId, label: b.label, ...(b.requestKey ? { requestKey: b.requestKey } : {}) }));
    feedTerminal(ctx, s, projectId, r.terminalId, b.terminalId);
    return { terminalId: r.terminalId, commandKey: r.commandKey, durability: r.durability, code: r.code };
  });
  post('/terminals/:tid/grants', async (s, c) => { const projectId = projectOf(c), terminalId = terminalOf(c); const b = await body(c, shareRouteBodies.terminalGrant); return changed(await ask(s, 'share.terminal.grant', { projectId, terminalId, ...b })); });
  post('/terminals/:tid/control', async (s, c) => { const projectId = projectOf(c), terminalId = terminalOf(c); const b = await body(c, shareRouteBodies.terminalControl); return changed(await ask(s, 'share.terminal.control', { projectId, terminalId, ...b })); });
  post('/terminals/:tid/reclaim', async (s, c) => { const projectId = projectOf(c), terminalId = terminalOf(c); const b = await body(c, shareRouteBodies.keyed); const r = await ask(s, 'share.terminal.reclaim', { projectId, terminalId, ...b }); return r.immediate ? r : changed(r); });
  post('/terminals/:tid/stop', async (s, c) => { const projectId = projectOf(c), terminalId = terminalOf(c); const b = await body(c, shareRouteBodies.keyed); const r = await ask(s, 'share.terminal.stop', { projectId, terminalId, ...b }); return r.immediate ? r : changed(r); });
  post('/terminals/:tid/watch', async (s, c) => { const projectId = projectOf(c), terminalId = terminalOf(c); const b = await body(c, shareRouteBodies.watch); return { watch: (await ask(s, 'share.terminal.watch', { projectId, terminalId, ...b })).watch }; });
  read('/terminals/:tid/output', async (s, c) => {
    const raw = c.req.query('after');
    if (raw !== undefined && raw !== '' && !/^\d{1,15}$/.test(raw)) throw new ShareRouteError('after is an offset this route gave.', 'BAD_REQUEST', 400);
    const r = await ask(s, 'share.terminal.read', { projectId: projectOf(c), terminalId: terminalOf(c), ...(raw ? { after: Number(raw) } : {}) });
    return { watch: r.watch, from: r.from, offset: r.offset, reset: r.reset, data: r.data };
  });
  post('/terminals/:tid/input', async (s, c) => { const projectId = projectOf(c), terminalId = terminalOf(c); const b = await body(c, shareRouteBodies.input); return { sent: (await ask(s, 'share.terminal.input', { projectId, terminalId, ...b })).sent }; });
  read('/terminals/:tid/attribution', async (s, c) => ({ entries: (await ask(s, 'share.terminal.attribution', { projectId: projectOf(c), terminalId: terminalOf(c) })).entries }));

  // ---------------------------------------------------------------- previews
  read('/previews', async (s, c) => ({ previews: (await ask(s, 'share.list', { projectId: projectOf(c) })).previews }));
  post('/previews', async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, shareRouteBodies.previewOffer);
    // the app's own service, remote door, dev page and MCP gateway are never a preview
    const reservedPorts = [...new Set(collabPorts(ctx).ownPorts?.() ?? [])].slice(0, 16);
    const r = changed(await ask(s, 'share.preview.offer', { projectId, label: b.label, port: b.port, reservedPorts, ...(b.requestKey ? { requestKey: b.requestKey } : {}) }));
    return { previewId: r.previewId, commandKey: r.commandKey, durability: r.durability, code: r.code };
  });
  post('/previews/:pid/grants', async (s, c) => { const projectId = projectOf(c), previewId = previewOf(c); const b = await body(c, shareRouteBodies.previewGrant); return changed(await ask(s, 'share.preview.grant', { projectId, previewId, ...b })); });
  post('/previews/:pid/stop', async (s, c) => { const projectId = projectOf(c), previewId = previewOf(c); const b = await body(c, shareRouteBodies.keyed); const r = await ask(s, 'share.preview.stop', { projectId, previewId, ...b }); return r.immediate ? r : changed(r); });
  post('/previews/:pid/open', async (s, c) => { const projectId = projectOf(c), previewId = previewOf(c); await body(c, shareRouteBodies.empty); const r = await ask(s, 'share.preview.open', { projectId, previewId }); return { port: r.port, url: r.url }; });
  // ---------------------------------------------------------------- computers (server/compute/shared.ts)
  const compute = () => { if (!ctx.sharedCompute) throw ctx.modules.offError('collaboration'); return ctx.sharedCompute; };
  read('/compute', (_s, c) => compute().look(projectOf(c)));
  post('/compute/people', async (_s, c) => { const projectId = projectOf(c); return compute().let(projectId, await body(c, shareRouteBodies.computePerson)); });
  post('/compute/work/:wid/stop', async (_s, c) => { const projectId = projectOf(c); await body(c, shareRouteBodies.empty); await compute().stopWork(param(c, 'wid', /^[a-z0-9-]{1,64}$/, 'work under way')); return compute().report(projectId); });

  post('/previews/:pid/close', async (s, c) => { const projectId = projectOf(c), previewId = previewOf(c); await body(c, shareRouteBodies.empty); return { closed: (await ask(s, 'share.preview.close', { projectId, previewId })).closed }; });
}
