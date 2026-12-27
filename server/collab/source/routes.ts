import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError, type CollabBody, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import { RECORD_ID_RE } from '../../../shared/collab/room.js';
import { PROPOSAL_STATUSES, SOURCE_BODY_MAX, SOURCE_DOC_BODY_MAX, SOURCE_LIMITS, sourceRouteBodies, type CollabSourceCode, type ProposalStatus, type SourceOp } from '../../../shared/collab/source.js';
import type { CollabService } from '../service.js';

/**
 * Source proposals' routes (package 4D), registered by the collaboration module beside 2E's and the room's, only while the
 * module is on (off, each answers 404 MODULE_OFF). All are under /api/collab/projects/:id/source:
 *
 *   GET  source                                         the accepted revision, the review policy, this PC's checkout of it, an integration in progress
 *   POST source/init                                    the host names its checkout's commit as the first accepted revision
 *   GET  source/proposals                               the proposal queue (?status=&after=&limit=)
 *   POST source/proposals                               a proposal from a local branch or the working tree
 *   POST source/proposals/from-document                 a shared document's checkpoint as a proposal (the documents' checkpoint and text, then the proposal)
 *   GET  source/proposals/:pid                          one proposal: revisions, reviews, line threads, files
 *   GET  source/proposals/:pid/diff                     a page of one revision's unified diff (?rev=&offset=)
 *   POST source/proposals/:pid/revise | rebase | withdraw
 *   POST source/proposals/:pid/reviews                  approve, ask for changes, or comment, on one revision
 *   POST source/proposals/:pid/comments                 a thread at a line of a revision, or a reply
 *   POST source/proposals/:pid/comments/:thread/resolve
 *   POST source/proposals/:pid/integrate | reject       on the host: integrate (one at a time, journalled); reject (kept)
 *   POST source/proposals/:pid/fetch                    its content into a new local branch (and optionally a new worktree)
 *   POST source/accepted/fetch                          the accepted revision rebuilt in this checkout (and optionally a branch)
 *   POST source/settings                                the review policy (required approvals)
 *
 * Git work runs in the folder of the local project this shared project is attached to (the side table and the local
 * project's folder, read at the moment of the request); the engine checks that folder again. Reads need the page key, as
 * every read. Every change needs the page key, this start's approval token and the app's own Origin, checked before the
 * body; no body above SOURCE_BODY_MAX is read (413).
 *
 * The remote door (`SOURCE_DOOR_ALLOWED`), following the room's choice (3B): reading everything, and line comments, which
 * are taking part in a discussion the person already belongs to. Proposing, revising, reviews (an approval moves a
 * proposal towards integration), integrating, rejecting, fetching into the checkout and the policy answer 403 through the
 * door: they change the project's source or this PC's checkout.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Proposals, reviews, integration and fetching into this PC\'s checkout are done in Lattice Aspect on the PC.';
const BASE = '/collab/projects/:id/source';

export const SOURCE_DOOR_ALLOWED: ReadonlySet<string> = new Set([`POST ${BASE}/proposals/:pid/comments`]);

export class SourceRouteError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 502 | 503 | 504;
  readonly conflicts?: unknown;
  constructor(message: string, code: string, status: SourceRouteError['status'], conflicts?: unknown) {
    super(message);
    this.name = 'SourceRouteError';
    this.code = code;
    this.status = status;
    if (conflicts !== undefined) this.conflicts = conflicts;
  }
}

const REFUSAL: Record<CollabSourceCode, [string, SourceRouteError['status']]> = {
  'no-identity': ['IDENTITY_NEEDED', 409], 'not-open': ['NOT_OPEN', 409], 'not-joined': ['NOT_JOINED', 409], 'access-removed': ['ACCESS_REMOVED', 409],
  'not-found': ['NOT_FOUND', 404], 'not-allowed': ['NOT_ALLOWED', 403], invalid: ['BAD_REQUEST', 400], limit: ['LIMIT', 429], conflict: ['CONFLICT', 409],
  'read-only': ['READ_ONLY', 403], 'key-reused': ['KEY_REUSED', 409], 'in-doubt': ['IN_DOUBT', 409], failed: ['ENGINE_FAILED', 502],
  'host-only': ['HOST_ONLY', 409], 'no-accepted': ['NO_ACCEPTED', 409], 'already-initialised': ['ALREADY_INITIALISED', 409], 'not-a-repo': ['NOT_A_REPO', 409],
  'bad-root': ['BAD_ROOT', 409], 'missing-history': ['MISSING_HISTORY', 409], lfs: ['LFS_REFUSED', 409], submodule: ['SUBMODULE_REFUSED', 409],
  symlink: ['SYMLINK_REFUSED', 409], 'bad-path': ['BAD_PATH', 409], 'case-collision': ['CASE_COLLISION', 409], 'too-large': ['TOO_LARGE', 413], empty: ['EMPTY', 409],
  stale: ['STALE', 409], 'not-ready': ['NOT_READY', 409], 'content-missing': ['CONTENT_MISSING', 409], mismatch: ['MISMATCH', 409], exists: ['EXISTS', 409],
  busy: ['BUSY', 429], 'git-failed': ['GIT_FAILED', 502], 'not-open-proposal': ['NOT_OPEN_PROPOSAL', 409],
};
/** What the host's refusal of a change becomes (the core's reject codes). */
const REJECTED: Record<string, [string, SourceRouteError['status'], string]> = {
  'revision-conflict': ['CONFLICT', 409, 'It changed since you read it; read it again.'],
  'not-allowed': ['NOT_ALLOWED', 403, 'The host did not allow this.'],
  'unknown-resource': ['NOT_FOUND', 404, 'There is no such thing you can see.'],
  'invalid-payload': ['BAD_REQUEST', 400, 'The host found the details not valid.'],
  'no-change': ['NO_CHANGE', 409, 'That changes nothing.'],
  exists: ['EXISTS', 409, 'That already exists.'],
  limit: ['LIMIT', 429, 'The project holds as many of these as it may.'],
};

function answer(c: Context, error: unknown) {
  if (error instanceof SourceRouteError) return c.json({ error: error.message, code: error.code, ...(error.conflicts !== undefined ? { conflicts: error.conflicts } : {}) }, error.status);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Try again with the same request key.', code: 'ENGINE_TIMEOUT' }, 504);
    if (error.code === 'BAD_REQUEST') return c.json({ error: 'The engine found the request not valid.', code: 'BAD_REQUEST' }, 400);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const param = (c: Context, name: string, re: RegExp, what: string): string => {
  const v = c.req.param(name) ?? '';
  if (!re.test(v) || v.length > 160) throw new SourceRouteError(`That is not ${what}.`, 'BAD_REQUEST', 400);
  return v;
};
const projectOf = (c: Context) => param(c, 'id', SHARED_PROJECT_ID_RE, 'a shared project\'s id') as CollabBody<'source.status'>['projectId'];
const proposalOf = (c: Context) => param(c, 'pid', RECORD_ID_RE, 'a proposal\'s id');
const threadOf = (c: Context) => param(c, 'thread', /^th_[0-9a-f]{32}$/, 'a thread\'s id');
const intQuery = (c: Context, name: string, min: number, max: number): number | undefined => {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d{1,12}$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new SourceRouteError(`${name} is a whole number from ${min} to ${max}.`, 'BAD_REQUEST', 400);
  return Number(raw);
};

/**
 * Follows the engine's source events for this service, once (package W1): the ids-only `source-change` becomes the
 * existing live message (`{ type: 'collab', k: 'project', p }`), as the room's and knowledge's do, so the Source tab reads
 * its routes again at once instead of waiting for its poll. Nothing of the proposal travels in it.
 */
const attached = new WeakSet<CollabService>();
export function attachSource(ctx: AppContext): void {
  const s = ctx.collab;
  if (!s || attached.has(s)) return;
  attached.add(s);
  s.supervisor.on('source-change', (e) => { s.feed.change('project', e.projectId); });
}

export function registerSourceRoutes(api: Hono, ctx: AppContext): void {
  const service = (): CollabService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    attachSource(ctx);
    return ctx.collab;
  };
  /** The folder of the local project this shared project is attached to, read now; null when it is attached to none. */
  const folderOf = (s: CollabService, projectId: string): string | null => {
    const local = s.table.get(projectId)?.localProjectId;
    return local ? ctx.store.state.projects.find((p) => p.id === local)?.rootPath ?? null : null;
  };
  const folder = (s: CollabService, projectId: string): string => {
    const root = folderOf(s, projectId);
    if (!root) throw new SourceRouteError('This shared project is not attached to a project folder in Lattice Aspect.', 'NOT_ATTACHED', 409);
    return root;
  };
  const ask = async <O extends SourceOp>(s: CollabService, op: O, b: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> => {
    const r = await s.supervisor.request(op as CollabOp & O, b) as { ok?: boolean; code?: CollabSourceCode; message?: string; conflicts?: unknown };
    if (r.ok === false) {
      const [code, status] = REFUSAL[r.code ?? 'failed'] ?? REFUSAL.failed;
      throw new SourceRouteError(r.message || 'The engine could not do that.', code, status, r.conflicts);
    }
    return r as Extract<CollabResult<O>, { ok: true }>;
  };
  const changed = <T extends { durability: string; code: string | null }>(r: T): T => {
    if (r.durability !== 'rejected') return r;
    const [code, status, text] = REJECTED[r.code ?? ''] ?? ['REJECTED', 409, 'The host did not accept this.'];
    throw new SourceRouteError(text, code, status);
  };

  const limit = (max: number) => bodyLimit({ maxSize: max, onError: (c) => c.json({ error: `A source request is at most ${max / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const read = (route: string, fn: (s: CollabService, c: Context) => unknown) => api.get(`${BASE}${route}`, async (c) => {
    try { return c.json(await fn(service(), c)); } catch (error) { return answer(c, error); }
  });
  const post = (route: string, fn: (s: CollabService, c: Context) => unknown, max = SOURCE_BODY_MAX) => {
    const p = `${BASE}${route}`;
    api.post(p, limit(max), async (c) => {
      try {
        const s = service();
        if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
        if (c.get('listener')?.door && !SOURCE_DOOR_ALLOWED.has(`POST ${p}`)) throw coded(DOOR_TEXT, 'FORBIDDEN');
        return c.json(await fn(s, c));
      } catch (error) {
        return answer(c, error);
      }
    });
  };

  read('', async (s, c) => {
    const projectId = projectOf(c), root = folderOf(s, projectId);
    const r = await ask(s, 'source.status', { projectId, ...(root ? { root } : {}) });
    return { accepted: r.accepted, settings: r.settings, checkout: r.checkout, journal: r.journal, attached: !!root };
  });
  post('/init', async (s, c) => { const projectId = projectOf(c); const b = await body(c, sourceRouteBodies.init); return changed(await ask(s, 'source.init', { projectId, root: folder(s, projectId), ...b })); });
  read('/proposals', async (s, c) => {
    const raw = c.req.query('status'), after = c.req.query('after');
    if (raw !== undefined && raw !== '' && !(PROPOSAL_STATUSES as readonly string[]).includes(raw)) throw new SourceRouteError(`status is one of ${PROPOSAL_STATUSES.join(', ')}.`, 'BAD_REQUEST', 400);
    if (after !== undefined && after !== '' && !/^p[0-9]{1,15}$/.test(after)) throw new SourceRouteError('after is a page position this route gave.', 'BAD_REQUEST', 400);
    const r = await ask(s, 'source.proposals', { projectId: projectOf(c), status: raw ? raw as ProposalStatus : undefined, after: after || undefined, limit: intQuery(c, 'limit', 1, SOURCE_LIMITS.pageItems) });
    return { proposals: r.proposals, next: r.next };
  });
  post('/proposals', async (s, c) => { const projectId = projectOf(c); const b = await body(c, sourceRouteBodies.propose); return changed(await ask(s, 'source.propose', { projectId, root: folder(s, projectId), ...b })); });
  post('/proposals/from-document', async (s, c) => {
    const projectId = projectOf(c), root = folder(s, projectId);
    const b = await body(c, sourceRouteBodies.fromDocument);
    const req = <O extends CollabOp>(op: O, bd: CollabBody<O>) => s.supervisor.request(op, bd) as Promise<{ ok?: boolean; code?: string; message?: string } & Record<string, unknown>>;
    const listed = await req('doc.list', { projectId });
    const doc = listed.ok ? (listed.docs as Array<{ docId: string; path: string; state: string }>).find((d) => d.docId === b.docId) : undefined;
    if (!doc) throw new SourceRouteError('There is no such shared document you can see.', 'NOT_FOUND', 404);
    // a checkpoint, then its text: the text must be the checkpoint's (a change between the two is said, never proposed)
    const cp = await req('doc.checkpoint', { projectId, docId: b.docId as never });
    if (!cp.ok) throw new SourceRouteError(cp.message || 'The document\'s checkpoint could not be taken.', cp.code === 'pending' ? 'PENDING' : 'DOC_REFUSED', 409);
    const t = await req('doc.text', { projectId, docId: b.docId as never });
    if (!t.ok || typeof t.text !== 'string') throw new SourceRouteError(t.ok ? 'The document is too large to propose from here.' : t.message || 'The document\'s text could not be read.', 'DOC_REFUSED', 409);
    if (t.hash !== cp.textHash) throw new SourceRouteError('The document changed while its checkpoint was taken; try again.', 'CHANGED', 409);
    return changed(await ask(s, 'source.propose.text', { projectId, root, title: b.title, body: b.body, files: [{ path: doc.path, text: t.text }], document: { docId: b.docId, checkpointId: cp.checkpointId as string }, ...(b.requestKey ? { requestKey: b.requestKey } : {}) }));
  }, SOURCE_DOC_BODY_MAX);
  read('/proposals/:pid', async (s, c) => (await ask(s, 'source.proposal', { projectId: projectOf(c), proposalId: proposalOf(c) })).proposal);
  read('/proposals/:pid/diff', async (s, c) => {
    const r = await ask(s, 'source.diff', { projectId: projectOf(c), proposalId: proposalOf(c), rev: intQuery(c, 'rev', 1, SOURCE_LIMITS.revisions), offset: intQuery(c, 'offset', 0, SOURCE_LIMITS.patchBytes * 2) });
    return { rev: r.rev, text: r.text, next: r.next, binary: r.binary };
  });
  post('/proposals/:pid/revise', async (s, c) => { const projectId = projectOf(c), proposalId = proposalOf(c); const b = await body(c, sourceRouteBodies.revise); return changed(await ask(s, 'source.revise', { projectId, proposalId, root: folder(s, projectId), ...b })); });
  post('/proposals/:pid/rebase', async (s, c) => { const projectId = projectOf(c), proposalId = proposalOf(c); const b = await body(c, sourceRouteBodies.plain); return changed(await ask(s, 'source.rebase', { projectId, proposalId, root: folder(s, projectId), ...b })); });
  post('/proposals/:pid/withdraw', async (s, c) => { const projectId = projectOf(c), proposalId = proposalOf(c); const b = await body(c, sourceRouteBodies.plain); return changed(await ask(s, 'source.withdraw', { projectId, proposalId, ...b })); });
  post('/proposals/:pid/reviews', async (s, c) => { const projectId = projectOf(c), proposalId = proposalOf(c); const b = await body(c, sourceRouteBodies.review); return changed(await ask(s, 'source.review', { projectId, proposalId, ...b })); });
  post('/proposals/:pid/comments', async (s, c) => { const projectId = projectOf(c), proposalId = proposalOf(c); const b = await body(c, sourceRouteBodies.comment); return changed(await ask(s, 'source.comment', { projectId, proposalId, ...b })); });
  post('/proposals/:pid/comments/:thread/resolve', async (s, c) => { const projectId = projectOf(c), proposalId = proposalOf(c), threadId = threadOf(c); const b = await body(c, sourceRouteBodies.resolve); return changed(await ask(s, 'source.comment.resolve', { projectId, proposalId, threadId, ...b })); });
  post('/proposals/:pid/integrate', async (s, c) => { const projectId = projectOf(c), proposalId = proposalOf(c); const b = await body(c, sourceRouteBodies.integrate); return changed(await ask(s, 'source.integrate', { projectId, proposalId, root: folder(s, projectId), ...b })); });
  post('/proposals/:pid/reject', async (s, c) => { const projectId = projectOf(c), proposalId = proposalOf(c); const b = await body(c, sourceRouteBodies.reject); return changed(await ask(s, 'source.reject', { projectId, proposalId, ...b })); });
  post('/proposals/:pid/fetch', async (s, c) => {
    const projectId = projectOf(c), proposalId = proposalOf(c); const b = await body(c, sourceRouteBodies.fetchProposal);
    const r = await ask(s, 'source.fetch', { projectId, root: folder(s, projectId), target: { kind: 'proposal', proposalId, ...b } });
    return { commit: r.commit, branch: r.branch, worktree: r.worktree, notes: r.notes };
  });
  post('/accepted/fetch', async (s, c) => {
    const projectId = projectOf(c); const b = await body(c, sourceRouteBodies.fetchAccepted);
    const r = await ask(s, 'source.fetch', { projectId, root: folder(s, projectId), target: { kind: 'accepted', ...b } });
    return { commit: r.commit, branch: r.branch, notes: r.notes };
  });
  post('/settings', async (s, c) => { const projectId = projectOf(c); const b = await body(c, sourceRouteBodies.settings); return changed(await ask(s, 'source.settings.set', { projectId, ...b })); });
}
