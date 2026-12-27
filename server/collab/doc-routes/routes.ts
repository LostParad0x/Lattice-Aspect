import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { PathScopeError, resolveInRoots } from '../../lib/paths.js';
import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError, type CollabBody, type CollabDocCode, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import { CONFLICT_ID_RE, DOC_ID_RE, DOC_ITEM_ID_RE, DOC_ROUTE_BODY_MAX, DRAFT_ID_RE, docRouteBodies, type DocBridgeView } from '../../../shared/collab/doc-live.js';
import type { CollabService } from '../service.js';
import { attachDocuments, docHub } from './hub.js';

/**
 * Shared documents' routes (package 4E), registered by the collaboration module beside the others, only while the module
 * is on (off, each answers 404 MODULE_OFF from the module registry). All are under /api/collab/projects/:id/docs and each
 * asks the engine's documents service one op (package 4C's, and the four this package adds; docs/collab/progress/4E.md):
 *
 *   GET  docs                                   the documents this person may see, each with its save and sync state
 *   POST docs                                   a new document (path, scope, starting text; a request key names one)
 *   POST docs/:doc/rename | delete | restore    the record: the id is kept; a delete is a tombstone, restored by choice
 *   POST docs/:doc/scope                        who may read it: another access scope this person holds
 *   GET  docs/:doc/text, docs/:doc/state        its text (when it fits one answer) and where it stands
 *   POST docs/:doc/checkpoint                   a reproducible checkpoint of the accepted text
 *   GET  docs/:doc/comments                     threads and suggestions, each anchored on this device's copy
 *   POST docs/:doc/comments                     a thread on a range, or a reply
 *   POST docs/:doc/comments/:thread/resolve     resolve or reopen a thread
 *   POST docs/:doc/suggestions                  suggest a replacement for a range
 *   POST docs/:doc/suggestions/:sug/decide      accept (the accepting person's own change), decline, or withdraw one's own
 *   GET  docs/drafts, docs/drafts/:draft/text   work kept for this device's people that did not enter a document, and its text
 *   POST docs/drafts/:draft/resolve             restore the deleted document and apply it, apply it again, or discard it
 *   GET  docs/bridge                            the folder bridged to the documents: its state, held files, why it paused
 *   POST docs/bridge/attach | detach            bridge a local folder (the attached local project's, or one inside it) or stop
 *   POST docs/bridge/resume | resolve           go on after a pause; decide about a file held for the person
 *   GET  docs/conflicts, docs/conflicts/:cf     the bridge's conflict proposals; one with base, theirs and mine by line range
 *   POST docs/conflicts/:cf/resolve             keep the shared text, use the proposed, keep both, keep as a draft, withdraw
 *
 * Live editing is not here: the editor's updates are binary and frequent, so they travel on the document's WebSocket
 * (socket.ts), admitted by the service's upgrade router exactly as the terminal and talk sockets are.
 *
 * Reads need the page key, as every read. Every change needs the page key (checked before any route runs), this start's
 * approval token and the app's own Origin, checked before the body is read; no body above DOC_ROUTE_BODY_MAX is read
 * (413); bodies are the strict schemas in shared/collab/doc-live.ts.
 *
 * The remote door (`DOC_DOOR_ALLOWED`): reading everything, commenting, resolving a thread and suggesting. Those change
 * no text and widen nobody's access; the host checks each as from the PC. Editing the text (the socket opens read-only
 * through the door), the record (create, rename, delete, restore, scope), checkpoints, deciding suggestions, drafts,
 * conflicts and the folder bridge are the PC's only: the bridge names a folder on this PC, and the others change what the
 * project holds.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Shared documents are edited, and folders bridged, only in Lattice Aspect on the PC. Through the remote door you can read, comment and suggest.';
const BASE = '/collab/projects/:id/docs';

/** The changes a paired device may make through the remote door, as `METHOD path`; every other document change is the PC's only. */
export const DOC_DOOR_ALLOWED: ReadonlySet<string> = new Set([
  `POST ${BASE}/:doc/comments`, `POST ${BASE}/:doc/comments/:thread/resolve`, `POST ${BASE}/:doc/suggestions`,
]);

/** A document route's refusal, with its own status. */
export class DocRouteError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 502 | 503 | 504;
  constructor(message: string, code: string, status: DocRouteError['status']) {
    super(message);
    this.name = 'DocRouteError';
    this.code = code;
    this.status = status;
  }
}

/** The engine's document refusals as the routes answer them; every code has a row (the test reads COLLAB_DOC_CODES). */
export const DOC_REFUSAL: Record<CollabDocCode, [string, DocRouteError['status']]> = {
  'no-identity': ['IDENTITY_NEEDED', 409], 'not-found': ['NOT_FOUND', 404], 'not-open': ['NOT_OPEN', 409], forbidden: ['NOT_ALLOWED', 403],
  'not-live': ['NOT_LIVE', 409], 'no-client-id': ['NO_WRITER_YET', 409], moved: ['MOVED', 409], 'too-large': ['TOO_LARGE', 413], busy: ['BUSY', 429],
  limit: ['LIMIT', 429], pending: ['PENDING', 409], 'bad-root': ['BAD_ROOT', 400], 'root-taken': ['ROOT_TAKEN', 409], invalid: ['BAD_REQUEST', 400],
  failed: ['ENGINE_FAILED', 502], 'read-only': ['READ_ONLY', 403], deleted: ['DELETED', 409], 'unknown-editor': ['NOT_OPEN', 409],
  'not-attached': ['NOT_ATTACHED', 409], refused: ['REFUSED', 409],
};

/** What the host's refusal of a document command becomes (the core's reject codes). */
const REJECTED: Record<string, [string, DocRouteError['status'], string]> = {
  'not-allowed': ['NOT_ALLOWED', 403, 'The host did not allow this.'],
  'unknown-resource': ['NOT_FOUND', 404, 'There is no such document you can see.'],
  'unknown-scope': ['NOT_FOUND', 404, 'There is no such scope you hold.'],
  'invalid-payload': ['BAD_REQUEST', 400, 'The host found the details not valid.'],
  'revision-conflict': ['CONFLICT', 409, 'It changed since you read it; read it again.'],
  limit: ['LIMIT', 429, 'The project holds as many of these as it may.'],
};

function answer(c: Context, error: unknown) {
  if (error instanceof DocRouteError) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof PathScopeError) return c.json({ error: 'That folder is not inside the local project this shared project is attached to.', code: 'BAD_ROOT' }, 400);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Try again.', code: 'ENGINE_TIMEOUT' }, 504);
    if (error.code === 'BAD_REQUEST') return c.json({ error: 'The engine found the request not valid.', code: 'BAD_REQUEST' }, 400);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const param = (c: Context, name: string, re: RegExp, what: string): string => {
  const v = c.req.param(name) ?? '';
  if (!re.test(v) || v.length > 160) throw new DocRouteError(`That is not ${what}.`, 'BAD_REQUEST', 400);
  return v;
};
type Pid = CollabBody<'doc.list'>['projectId'];
const projectOf = (c: Context) => param(c, 'id', SHARED_PROJECT_ID_RE, 'a shared project\'s id') as Pid;
const docOf = (c: Context) => param(c, 'doc', DOC_ID_RE, 'a document\'s id');
const itemOf = (c: Context, name: string) => param(c, name, DOC_ITEM_ID_RE, 'a comment\'s or suggestion\'s id');

/** One document op; a coded refusal becomes the route's answer. */
export async function askDoc<O extends CollabOp>(s: CollabService, op: O, b: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> {
  const r = await s.supervisor.request(op, b) as { ok?: boolean; code?: CollabDocCode; message?: string };
  if (r.ok === false) {
    const [code, status] = DOC_REFUSAL[r.code ?? 'failed'] ?? DOC_REFUSAL.failed;
    throw new DocRouteError(r.message || 'The engine could not do that.', code, status);
  }
  return r as Extract<CollabResult<O>, { ok: true }>;
}

/** A command's answer: the host's refusal, once known, is the route's answer with its own status. */
const changed = <T extends { durability: string; code: string | null }>(r: T): T => {
  if (r.durability !== 'rejected') return r;
  const [code, status, text] = REJECTED[r.code ?? ''] ?? ['REJECTED', 409, 'The host did not accept this.'];
  throw new DocRouteError(text, code, status);
};

/**
 * The folder a bridge may take: the local project this shared project is attached to, or a folder inside it, after
 * symlinks (lib/paths.ts resolveInRoots: the path as written must lie in the root before anything is looked up). The
 * engine checks it again (an existing folder, not a drive root, not its own data folder, not overlapping another bridge).
 */
export function bridgeRootFor(ctx: AppContext, s: CollabService, projectId: string, asked: string | undefined): string {
  const localId = s.table.get(projectId)?.localProjectId;
  const local = localId ? ctx.store.state.projects.find((p) => p.id === localId && !p.archived) : undefined;
  if (!local?.rootPath) throw new DocRouteError('This shared project is not attached to a local project with a folder on this PC; attach it first.', 'NO_LOCAL_FOLDER', 409);
  return resolveInRoots(asked ?? local.rootPath, [local.rootPath]);
}

export function registerDocumentRoutes(api: Hono, ctx: AppContext): void {
  const service = (): CollabService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    attachDocuments(ctx);
    return ctx.collab;
  };

  const limit = bodyLimit({ maxSize: DOC_ROUTE_BODY_MAX, onError: (c) => c.json({ error: `A document request is at most ${DOC_ROUTE_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const read = (route: string, fn: (s: CollabService, c: Context) => unknown) => api.get(`${BASE}${route}`, async (c) => {
    try { return c.json(await fn(service(), c)); } catch (error) { return answer(c, error); }
  });
  const post = (route: string, fn: (s: CollabService, c: Context) => unknown) => {
    const path = `${BASE}${route}`;
    api.post(path, limit, async (c) => {
      try {
        const s = service();
        if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
        if (c.get('listener')?.door && !DOC_DOOR_ALLOWED.has(`POST ${path}`)) throw coded(DOOR_TEXT, 'FORBIDDEN');
        return c.json(await fn(s, c));
      } catch (error) {
        return answer(c, error);
      }
    });
  };

  // ---------------------------------------------------------------- documents and their records
  read('', async (s, c) => ({ docs: (await askDoc(s, 'doc.list', { projectId: projectOf(c) })).docs }));
  post('', async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, docRouteBodies.create);
    const r = await askDoc(s, 'doc.create', { projectId, path: b.path, scopeId: b.scopeId ?? 'project', ...(b.text !== undefined ? { text: b.text } : {}), ...(b.requestKey ? { requestKey: b.requestKey } : {}) });
    return changed(r);
  });
  post('/:doc/rename', async (s, c) => { const projectId = projectOf(c), docId = docOf(c); const b = await body(c, docRouteBodies.rename); return changed(await askDoc(s, 'doc.rename', { projectId, docId, path: b.path })); });
  post('/:doc/delete', async (s, c) => { const projectId = projectOf(c), docId = docOf(c); await body(c, docRouteBodies.empty); return changed(await askDoc(s, 'doc.delete', { projectId, docId })); });
  post('/:doc/restore', async (s, c) => { const projectId = projectOf(c), docId = docOf(c); await body(c, docRouteBodies.empty); return changed(await askDoc(s, 'doc.restore', { projectId, docId })); });
  post('/:doc/scope', async (s, c) => { const projectId = projectOf(c), docId = docOf(c); const b = await body(c, docRouteBodies.scope); return changed(await askDoc(s, 'doc.scope', { projectId, docId, scopeId: b.scopeId })); });
  read('/:doc/text', async (s, c) => { const { ok: _ok, ...r } = await askDoc(s, 'doc.text', { projectId: projectOf(c), docId: docOf(c) }); return r; });
  read('/:doc/state', async (s, c) => { const { ok: _ok, ...r } = await askDoc(s, 'doc.state', { projectId: projectOf(c), docId: docOf(c) }); return r; });
  post('/:doc/checkpoint', async (s, c) => { const projectId = projectOf(c), docId = docOf(c); await body(c, docRouteBodies.empty); const { ok: _ok, ...r } = await askDoc(s, 'doc.checkpoint', { projectId, docId }); return changed(r); });

  // ---------------------------------------------------------------- comments and suggestions
  read('/:doc/comments', async (s, c) => { const r = await askDoc(s, 'doc.comments', { projectId: projectOf(c), docId: docOf(c) }); return { threads: r.threads, suggestions: r.suggestions }; });
  post('/:doc/comments', async (s, c) => {
    const projectId = projectOf(c), docId = docOf(c);
    const b = await body(c, docRouteBodies.comment);
    if (b.to < b.from) throw new DocRouteError('A comment covers a range from its start to its end.', 'BAD_REQUEST', 400);
    return changed(await askDoc(s, 'doc.comment', { projectId, docId, from: b.from, to: b.to, body: b.body, ...(b.replyTo ? { replyTo: b.replyTo } : {}) }));
  });
  post('/:doc/comments/:thread/resolve', async (s, c) => { const projectId = projectOf(c), docId = docOf(c), threadId = itemOf(c, 'thread'); const b = await body(c, docRouteBodies.commentResolve); return changed(await askDoc(s, 'doc.comment.resolve', { projectId, docId, threadId, resolved: b.resolved })); });
  post('/:doc/suggestions', async (s, c) => {
    const projectId = projectOf(c), docId = docOf(c);
    const b = await body(c, docRouteBodies.suggest);
    if (b.to < b.from) throw new DocRouteError('A suggestion covers a range from its start to its end.', 'BAD_REQUEST', 400);
    return changed(await askDoc(s, 'doc.suggest', { projectId, docId, from: b.from, to: b.to, replacement: b.replacement, ...(b.note ? { note: b.note } : {}) }));
  });
  post('/:doc/suggestions/:sug/decide', async (s, c) => { const projectId = projectOf(c), docId = docOf(c), suggestionId = itemOf(c, 'sug'); const b = await body(c, docRouteBodies.decide); const { ok: _ok, ...r } = await askDoc(s, 'doc.suggestion.decide', { projectId, docId, suggestionId, decision: b.decision }); return changed(r); });

  // ---------------------------------------------------------------- drafts
  read('/drafts', async (s, c) => ({ drafts: (await askDoc(s, 'doc.drafts', { projectId: projectOf(c) })).drafts }));
  read('/drafts/:draft/text', async (s, c) => { const { ok: _ok, ...r } = await askDoc(s, 'doc.draft.text', { projectId: projectOf(c), draftId: param(c, 'draft', DRAFT_ID_RE, 'a draft\'s id') }); return r; });
  post('/drafts/:draft/resolve', async (s, c) => { const projectId = projectOf(c), draftId = param(c, 'draft', DRAFT_ID_RE, 'a draft\'s id'); const b = await body(c, docRouteBodies.draftResolve); const { ok: _ok, ...r } = await askDoc(s, 'doc.draft.resolve', { projectId, draftId, choice: b.choice }); return r; });

  // ---------------------------------------------------------------- the folder bridge
  read('/bridge', async (s, c): Promise<DocBridgeView> => {
    const projectId = projectOf(c);
    const hub = docHub(s);
    const r = await s.supervisor.request('doc.bridge.status', { projectId }) as unknown as { ok: boolean; code?: CollabDocCode; message?: string } & Partial<Omit<Extract<CollabResult<'doc.bridge.status'>, { ok: true }>, 'ok'>>;
    if (r.ok === false && r.code === 'not-attached') return { attached: false, root: hub.rootOf(projectId), status: null, reason: hub.rootOf(projectId) ? 'engine-restarted' : null, files: [], extraLocal: 0, collisions: 0 };
    if (r.ok === false) { const [code, status] = DOC_REFUSAL[r.code ?? 'failed'] ?? DOC_REFUSAL.failed; throw new DocRouteError(r.message || 'The engine could not do that.', code, status); }
    return { attached: true, root: hub.rootOf(projectId), status: r.status ?? null, reason: r.reason ?? null, files: r.files ?? [], extraLocal: r.extraLocal ?? 0, collisions: r.collisions ?? 0 };
  });
  post('/bridge/attach', async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, docRouteBodies.bridgeAttach);
    const root = bridgeRootFor(ctx, s, projectId, b.root);
    const r = await askDoc(s, 'doc.bridge.attach', { projectId, root });
    docHub(s).remember(projectId, root);
    return { status: r.status, reason: r.reason, root };
  });
  post('/bridge/detach', async (s, c) => { const projectId = projectOf(c); await body(c, docRouteBodies.empty); const r = await askDoc(s, 'doc.bridge.detach', { projectId }); docHub(s).forget(projectId); return { detached: r.detached }; });
  post('/bridge/resume', async (s, c) => { const projectId = projectOf(c); const b = await body(c, docRouteBodies.bridgeResume); return { status: (await askDoc(s, 'doc.bridge.resume', { projectId, acceptRoot: b.acceptRoot })).status }; });
  post('/bridge/resolve', async (s, c) => { const projectId = projectOf(c); const b = await body(c, docRouteBodies.bridgeResolve); return { state: (await askDoc(s, 'doc.bridge.resolve', { projectId, path: b.path, choice: b.choice })).state }; });

  // ---------------------------------------------------------------- the bridge's conflict proposals
  read('/conflicts', async (s, c) => ({ conflicts: (await askDoc(s, 'doc.conflicts', { projectId: projectOf(c) })).conflicts }));
  read('/conflicts/:cf', async (s, c) => { const { ok: _ok, ...r } = await askDoc(s, 'doc.conflict', { projectId: projectOf(c), conflictId: param(c, 'cf', CONFLICT_ID_RE, 'a conflict\'s id') }); return r; });
  post('/conflicts/:cf/resolve', async (s, c) => { const projectId = projectOf(c), conflictId = param(c, 'cf', CONFLICT_ID_RE, 'a conflict\'s id'); const b = await body(c, docRouteBodies.conflictResolve); const { ok: _ok, ...r } = await askDoc(s, 'doc.conflict.resolve', { projectId, conflictId, choice: b.choice }); return r; });
}
