import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { SHARED_PROJECT_ID_RE, TOKEN_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError, type CollabBody, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import {
  DRAFT_STATUSES, ITEM_KINDS, KNOWLEDGE_BODY_MAX, KNOWLEDGE_LIMITS, PASSAGE_KINDS, knowledgeRouteBodies,
  type CollabKnowledgeCode, type DraftStatus, type ItemKind, type ItemSource, type KnowledgeOp, type PassageKind,
} from '../../../shared/collab/knowledge.js';
import { DECISION_STATUSES, RECORD_ID_RE, type DecisionStatus } from '../../../shared/collab/room.js';
import type { CollabService } from '../service.js';

/**
 * Shared knowledge and the decision log's routes (package 3D), registered by the collaboration module beside the room's,
 * only while the module is on (off, each answers 404 MODULE_OFF from the module registry). Under /api/collab/projects/:id:
 *
 *   GET  knowledge/search                    passages for ?q= (&kinds=item,draft,instruction,decision &drafts=1 &superseded=0 &limit=)
 *   GET  knowledge/items, POST knowledge/items          the knowledge set (?kind=&after=&limit=); a contribution
 *   GET  knowledge/items/:item                          one item with its earlier versions
 *   POST knowledge/items/:item/revise | withdraw        a new version (against its revision); withdrawing it
 *   GET  knowledge/drafts, POST knowledge/drafts        drafted summaries and action lists (?status=&after=&limit=); a new draft
 *   GET  knowledge/drafts/:draft                        one draft with each source's standing
 *   POST knowledge/drafts/:draft/accept | decline       under the room's policy
 *   GET  knowledge/instructions, POST knowledge/instructions   shared agent instructions per scope, with who set each version; a new version
 *   GET  knowledge/context                              what an agent's context builder receives (?scopes=a,b &q= &limit=)
 *   GET  decisions                                      the decision log (?status=&after=&limit=), each with its links, history and what cites it
 *   GET  decisions/:dec, POST decisions/:dec/links      one decision; linking it to discussions, proposals, issues, documents, knowledge
 *
 * Proposing, accepting and superseding decisions stay the room's routes (package 3B); these add the links and the log.
 *
 * Reads need the page key, as every read. Every change needs the page key, this start's approval token and the app's own
 * Origin, checked before the body is read; no body above KNOWLEDGE_BODY_MAX is read (413). The remote door follows 3B:
 * reading is allowed, and every change here answers 403 through it (they settle what the project knows and what agents
 * are told, as tasks and decisions do).
 *
 * An item contributed from a shared document names only the document and a range: the route reads the text and its hash
 * from the engine itself, so an item said to come from a document holds that document's words at that revision.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Shared knowledge, drafts, agent instructions and decision links change only in Lattice Aspect on the PC.';
const K = '/collab/projects/:id/knowledge';
const D = '/collab/projects/:id/decisions';

/** The changes a paired device may make here through the remote door: none (3B's rule for tasks and decisions). */
export const KNOWLEDGE_DOOR_ALLOWED: ReadonlySet<string> = new Set();

export class KnowledgeRouteError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 502 | 503 | 504;
  readonly current?: unknown;
  constructor(message: string, code: string, status: KnowledgeRouteError['status'], current?: unknown) {
    super(message);
    this.name = 'KnowledgeRouteError';
    this.code = code;
    this.status = status;
    if (current !== undefined) this.current = current;
  }
}

const REFUSAL: Record<CollabKnowledgeCode, [string, KnowledgeRouteError['status']]> = {
  'no-identity': ['IDENTITY_NEEDED', 409], 'not-open': ['NOT_OPEN', 409], 'not-joined': ['NOT_JOINED', 409], 'access-removed': ['ACCESS_REMOVED', 409],
  'not-found': ['NOT_FOUND', 404], 'not-allowed': ['NOT_ALLOWED', 403], invalid: ['BAD_REQUEST', 400], limit: ['LIMIT', 429], conflict: ['CONFLICT', 409],
  'read-only': ['READ_ONLY', 403], 'key-reused': ['KEY_REUSED', 409], 'in-doubt': ['IN_DOUBT', 409], failed: ['ENGINE_FAILED', 502],
};
const REJECTED: Record<string, [string, KnowledgeRouteError['status'], string]> = {
  'revision-conflict': ['CONFLICT', 409, 'It changed since you read it; here it is as it is now.'],
  'not-allowed': ['NOT_ALLOWED', 403, 'The host did not allow this.'],
  'unknown-resource': ['NOT_FOUND', 404, 'There is no such thing you can see.'],
  'unknown-scope': ['NOT_FOUND', 404, 'There is no such scope you hold.'],
  'invalid-payload': ['BAD_REQUEST', 400, 'The host found the details not valid.'],
  'no-change': ['NO_CHANGE', 409, 'Nothing would change.'],
  limit: ['LIMIT', 429, 'The project holds as many of these as it may.'],
};
/** A shared document's refusal when the route reads its text (package 4C's codes); a hidden one is answered as a missing one. */
const DOC_REFUSAL: Record<string, [string, KnowledgeRouteError['status'], string]> = {
  'not-found': ['NOT_FOUND', 404, 'There is no such document you can see.'],
  forbidden: ['NOT_FOUND', 404, 'There is no such document you can see.'],
  'not-open': ['NOT_OPEN', 409, 'That shared project is not open in this engine.'],
  'not-live': ['NOT_LIVE', 409, 'That document has no text on this device yet, or is shared as versions only.'],
  'no-identity': ['IDENTITY_NEEDED', 409, 'This device has no identity yet.'],
};

function answer(c: Context, error: unknown) {
  if (error instanceof KnowledgeRouteError) return c.json({ error: error.message, code: error.code, ...(error.current !== undefined ? { current: error.current } : {}) }, error.status);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Try again with the same request key.', code: 'ENGINE_TIMEOUT' }, 504);
    if (error.code === 'BAD_REQUEST') return c.json({ error: 'The engine found the request not valid.', code: 'BAD_REQUEST' }, 400);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const bad = (message: string) => new KnowledgeRouteError(message, 'BAD_REQUEST', 400);
const param = (c: Context, name: string, re: RegExp, what: string): string => {
  const v = c.req.param(name) ?? '';
  if (!re.test(v) || v.length > 160) throw bad(`That is not ${what}.`);
  return v;
};
const projectOf = (c: Context) => param(c, 'id', SHARED_PROJECT_ID_RE, 'a shared project\'s id') as CollabBody<'knowledge.items'>['projectId'];
const itemOf = (c: Context) => param(c, 'item', RECORD_ID_RE, 'a knowledge item\'s id');
const draftOf = (c: Context) => param(c, 'draft', RECORD_ID_RE, 'a draft\'s id');
const decisionOf = (c: Context) => param(c, 'dec', RECORD_ID_RE, 'a decision\'s id');
const cursorQuery = (c: Context, name: string): string | undefined => {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  if (!/^p[0-9]{1,15}$/.test(raw)) throw bad(`${name} is a page position this route gave.`);
  return raw;
};
const limitQuery = (c: Context, max: number): number | undefined => {
  const raw = c.req.query('limit');
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > max) throw bad(`limit is a whole number from 1 to ${max}.`);
  return Number(raw);
};
const oneOf = <T extends string>(c: Context, name: string, values: readonly T[]): T | undefined => {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  if (!(values as readonly string[]).includes(raw)) throw bad(`${name} is one of ${values.join(', ')}.`);
  return raw as T;
};
const flagQuery = (c: Context, name: string): boolean | undefined => {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw bad(`${name} is 1 or 0.`);
};
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const queryText = (c: Context, required: boolean): string | undefined => {
  const raw = c.req.query('q');
  if (raw === undefined || raw.trim() === '') { if (required) throw bad('q is the words to search for.'); return undefined; }
  if (raw.length > KNOWLEDGE_LIMITS.queryChars || CONTROL_RE.test(raw)) throw bad(`q is at most ${KNOWLEDGE_LIMITS.queryChars} characters of plain text.`);
  return raw;
};
const listQuery = <T extends string>(c: Context, name: string, check: (v: string) => boolean, max: number, what: string): T[] | undefined => {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  const list = raw.split(',');
  if (list.length > max || list.some((v) => !check(v)) || new Set(list).size !== list.length) throw bad(`${name} is a comma-separated list of ${what}.`);
  return list as T[];
};

/** Follows the engine's knowledge events for this service, once: an ids-only change becomes the existing live message. */
const attached = new WeakSet<CollabService>();
export function attachKnowledge(ctx: AppContext): void {
  const s = ctx.collab;
  if (!s || attached.has(s)) return;
  attached.add(s);
  s.supervisor.on('knowledge-change', (e) => { s.feed.change('project', e.projectId); });
}

export function registerKnowledgeRoutes(api: Hono, ctx: AppContext): void {
  const service = (): CollabService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    attachKnowledge(ctx);
    return ctx.collab;
  };
  const ask = async <O extends KnowledgeOp>(s: CollabService, op: O, b: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> => {
    const r = await s.supervisor.request(op as CollabOp & O, b) as { ok?: boolean; code?: CollabKnowledgeCode; message?: string };
    if (r.ok === false) {
      const [code, status] = REFUSAL[r.code ?? 'failed'] ?? REFUSAL.failed;
      throw new KnowledgeRouteError(r.message || 'The engine could not do that.', code, status);
    }
    return r as Extract<CollabResult<O>, { ok: true }>;
  };
  const changed = <T extends { durability: string; code: string | null; current?: unknown }>(r: T): T => {
    if (r.durability !== 'rejected') return r;
    const [code, status, text] = REJECTED[r.code ?? ''] ?? ['REJECTED', 409, 'The host did not accept this.'];
    throw new KnowledgeRouteError(text, code, status, r.current ?? undefined);
  };
  /** A shared document's text and hash, read from this device's engine, and the part chosen of it. */
  const fromDocument = async (s: CollabService, projectId: CollabBody<'doc.text'>['projectId'], docId: string, range: { from: number; to: number } | null): Promise<{ text: string; source: ItemSource }> => {
    const r = await s.supervisor.request('doc.text', { projectId, docId }) as { ok: boolean; code?: string; text?: string | null; hash?: string };
    if (!r.ok) {
      const [code, status, text] = DOC_REFUSAL[r.code ?? ''] ?? ['ENGINE_FAILED', 502, 'The document could not be read.'];
      throw new KnowledgeRouteError(text, code, status);
    }
    if (typeof r.text !== 'string' || typeof r.hash !== 'string') throw new KnowledgeRouteError('That document is too large to take from here; choose a shorter document or copy the part as a note.', 'TOO_LARGE', 413);
    if (range && range.to > r.text.length) throw bad('The range goes past the end of the document.');
    const text = range ? r.text.slice(range.from, range.to) : r.text;
    if (!text.trim()) throw bad('The part chosen of the document is empty.');
    if (text.length > KNOWLEDGE_LIMITS.textChars || CONTROL_RE.test(text)) throw bad(`An item holds at most ${KNOWLEDGE_LIMITS.textChars} characters of plain text; choose a shorter range.`);
    return { text, source: { kind: 'document', docId, textHash: r.hash, range } };
  };

  const limit = bodyLimit({ maxSize: KNOWLEDGE_BODY_MAX, onError: (c) => c.json({ error: `A knowledge request is at most ${KNOWLEDGE_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const read = (path: string, fn: (s: CollabService, c: Context) => unknown) => api.get(path, async (c) => {
    try { return c.json(await fn(service(), c)); } catch (error) { return answer(c, error); }
  });
  const post = (path: string, fn: (s: CollabService, c: Context) => unknown) => {
    api.post(path, limit, async (c) => {
      try {
        const s = service();
        if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
        if (c.get('listener')?.door && !KNOWLEDGE_DOOR_ALLOWED.has(`POST ${path}`)) throw coded(DOOR_TEXT, 'FORBIDDEN');
        return c.json(await fn(s, c));
      } catch (error) {
        return answer(c, error);
      }
    });
  };

  read(`${K}/search`, async (s, c) => {
    const r = await ask(s, 'knowledge.search', {
      projectId: projectOf(c), query: queryText(c, true)!, kinds: listQuery<PassageKind>(c, 'kinds', (v) => (PASSAGE_KINDS as readonly string[]).includes(v), 4, PASSAGE_KINDS.join(', ')),
      drafts: flagQuery(c, 'drafts'), superseded: flagQuery(c, 'superseded'), limit: limitQuery(c, KNOWLEDGE_LIMITS.results),
    });
    return { results: r.results, history: r.history };
  });
  read(`${K}/items`, async (s, c) => {
    const r = await ask(s, 'knowledge.items', { projectId: projectOf(c), kind: oneOf<ItemKind>(c, 'kind', ITEM_KINDS), after: cursorQuery(c, 'after'), limit: limitQuery(c, KNOWLEDGE_LIMITS.pageItems) });
    return { items: r.items, next: r.next };
  });
  post(`${K}/items`, async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, knowledgeRouteBodies.contribute);
    const { requestKey, ...rest } = b;
    let text = rest.text, source = rest.source as ItemSource;
    if (rest.source.kind === 'document') ({ text, source } = await fromDocument(s, projectId, rest.source.docId, rest.source.range));
    return changed(await ask(s, 'knowledge.contribute', { projectId, scopeId: rest.scopeId, title: rest.title, text: text!, source, tags: rest.tags, ...(requestKey ? { requestKey } : {}) }));
  });
  read(`${K}/items/:item`, async (s, c) => { const r = await ask(s, 'knowledge.item', { projectId: projectOf(c), itemId: itemOf(c) }); return { item: r.item, versions: r.versions }; });
  post(`${K}/items/:item/revise`, async (s, c) => {
    const projectId = projectOf(c), itemId = itemOf(c);
    const b = await body(c, knowledgeRouteBodies.revise);
    const set: CollabBody<'knowledge.revise'>['set'] = { ...(b.title !== undefined ? { title: b.title } : {}), ...(b.text !== undefined ? { text: b.text } : {}), ...(b.tags !== undefined ? { tags: b.tags } : {}), ...(b.source ? { source: b.source } : {}) };
    if (b.fromDocument) {
      const current = (await ask(s, 'knowledge.item', { projectId, itemId })).item;
      if (current.source.kind !== 'document') throw bad('This item was not taken from a shared document.');
      const taken = await fromDocument(s, projectId, current.source.docId, b.fromDocument.range);
      set.text = taken.text;
      set.source = taken.source;
    }
    return changed(await ask(s, 'knowledge.revise', { projectId, itemId, expectedRevision: b.expectedRevision, set, ...(b.requestKey ? { requestKey: b.requestKey } : {}) }));
  });
  post(`${K}/items/:item/withdraw`, async (s, c) => { const projectId = projectOf(c), itemId = itemOf(c); const b = await body(c, knowledgeRouteBodies.withdraw); return changed(await ask(s, 'knowledge.withdraw', { projectId, itemId, ...b })); });
  read(`${K}/drafts`, async (s, c) => {
    const r = await ask(s, 'knowledge.drafts', { projectId: projectOf(c), status: oneOf<DraftStatus>(c, 'status', DRAFT_STATUSES), after: cursorQuery(c, 'after'), limit: limitQuery(c, KNOWLEDGE_LIMITS.pageItems) });
    return { drafts: r.drafts, next: r.next };
  });
  post(`${K}/drafts`, async (s, c) => { const projectId = projectOf(c); const b = await body(c, knowledgeRouteBodies.draft); return changed(await ask(s, 'knowledge.draft.create', { projectId, ...b })); });
  read(`${K}/drafts/:draft`, async (s, c) => (await ask(s, 'knowledge.draft', { projectId: projectOf(c), draftId: draftOf(c) })).draft);
  post(`${K}/drafts/:draft/accept`, async (s, c) => { const projectId = projectOf(c), draftId = draftOf(c); const b = await body(c, knowledgeRouteBodies.decide); return changed(await ask(s, 'knowledge.draft.accept', { projectId, draftId, ...b })); });
  post(`${K}/drafts/:draft/decline`, async (s, c) => { const projectId = projectOf(c), draftId = draftOf(c); const b = await body(c, knowledgeRouteBodies.decide); return changed(await ask(s, 'knowledge.draft.decline', { projectId, draftId, ...b })); });
  read(`${K}/instructions`, async (s, c) => ({ scopes: (await ask(s, 'knowledge.instructions', { projectId: projectOf(c) })).scopes }));
  post(`${K}/instructions`, async (s, c) => { const projectId = projectOf(c); const b = await body(c, knowledgeRouteBodies.instructions); return changed(await ask(s, 'knowledge.instructions.set', { projectId, ...b })); });
  read(`${K}/context`, async (s, c) => {
    const r = await ask(s, 'knowledge.context', {
      projectId: projectOf(c), scopeIds: listQuery<string>(c, 'scopes', (v) => TOKEN_RE.test(v), 64, 'scope ids'), query: queryText(c, false), limit: limitQuery(c, KNOWLEDGE_LIMITS.contextPassages),
    });
    return r.context;
  });
  read(D, async (s, c) => {
    const r = await ask(s, 'decisions.log', { projectId: projectOf(c), status: oneOf<DecisionStatus>(c, 'status', DECISION_STATUSES), after: cursorQuery(c, 'after'), limit: limitQuery(c, KNOWLEDGE_LIMITS.pageItems) });
    return { decisions: r.decisions, next: r.next };
  });
  read(`${D}/:dec`, async (s, c) => (await ask(s, 'decisions.get', { projectId: projectOf(c), decisionId: decisionOf(c) })).decision);
  post(`${D}/:dec/links`, async (s, c) => { const projectId = projectOf(c), decisionId = decisionOf(c); const b = await body(c, knowledgeRouteBodies.links); return changed(await ask(s, 'knowledge.decision.link', { projectId, decisionId, ...b })); });
}
