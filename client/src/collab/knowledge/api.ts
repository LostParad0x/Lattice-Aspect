import { approvalToken, ApiError, request } from '../../api';
import type { DecisionLogView, DraftKind, DraftStatus, DraftView, InstructionsView, ItemKind, ItemSource, ItemVersion, ItemView, KnowledgeRef, PassageKind, SearchResult } from '@shared/collab/knowledge';
import type { DecisionStatus, RoomConversationView, RoomMessageView, RoomTaskView } from '@shared/collab/room';
import type { DocListEntry } from '@shared/collab/doc-live';

/**
 * The page's client for shared knowledge and the decision log (package P1, over package 3D's seventeen routes under
 * /api/collab/projects/:id/knowledge and /decisions), and the two room reads the tabs need (the conversations, which
 * name the scopes this person holds and the room's settings, and the tasks a link may name). Reads are the app's
 * ordinary GETs; every change also carries this start's approval token, fetched once and again after a 403. A refused
 * change is never sent again by itself.
 */
let token: string | undefined;
export async function change<T>(method: string, url: string, data: unknown = {}): Promise<T> {
  if (!token) token = await approvalToken();
  try { return await request<T>(method, url, data, { 'x-agentic-os-approval': token }); }
  catch (error) { if (error instanceof ApiError && error.status === 403) token = undefined; throw error; }
}
const e = encodeURIComponent;
export const projectBase = (id: string) => `/api/collab/projects/${e(id)}`;
const K = (id: string) => `${projectBase(id)}/knowledge`;
const qs = (o: Record<string, string | number | boolean | undefined>) => {
  const p = Object.entries(o).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${e(typeof v === 'boolean' ? (v ? '1' : '0') : String(v))}`);
  return p.length ? `?${p.join('&')}` : '';
};

/** What a change answers: the command's key and where it stands. */
export interface Written { commandKey: string; durability: string; code: string | null }
export interface RoomAnswer { conversations: RoomConversationView[]; history: 'complete' | 'partial'; settings: { readReceipts: boolean; presenceFocus: boolean; decisionsBy: 'owners' | 'maintainers' } }

/** A route's source for a contribution: a shared document by its id and range only (the service reads its text). */
export type ContributeSource = { kind: 'document'; docId: string; range: { from: number; to: number } | null } | Exclude<ItemSource, { kind: 'document' }>;
export interface ContributeInput { scopeId: string; title: string; text?: string; source: ContributeSource; tags: string[]; requestKey?: string }
export interface DraftInput { scopeId: string; kind: DraftKind; title: string; text: string; uncertainty: string; confidence: 'low' | 'medium' | 'high'; actions: Array<{ text: string; owner: null }>; sources: KnowledgeRef[]; requestKey?: string }

export const knowledgeApi = {
  // reads
  search: (id: string, q: string, o: { kinds?: PassageKind[]; drafts?: boolean; superseded?: boolean; limit?: number } = {}) =>
    request<{ results: SearchResult[]; history: 'complete' | 'partial' }>('GET', `${K(id)}/search${qs({ q, kinds: o.kinds?.join(','), drafts: o.drafts, superseded: o.superseded, limit: o.limit })}`),
  items: (id: string, o: { kind?: ItemKind; after?: string; limit?: number } = {}) => request<{ items: ItemView[]; next: string | null }>('GET', `${K(id)}/items${qs(o)}`),
  item: (id: string, itemId: string) => request<{ item: ItemView; versions: ItemVersion[] }>('GET', `${K(id)}/items/${e(itemId)}`),
  drafts: (id: string, o: { status?: DraftStatus; after?: string; limit?: number } = {}) => request<{ drafts: DraftView[]; next: string | null }>('GET', `${K(id)}/drafts${qs(o)}`),
  draft: (id: string, draftId: string) => request<DraftView>('GET', `${K(id)}/drafts/${e(draftId)}`),
  instructions: (id: string) => request<{ scopes: InstructionsView[] }>('GET', `${K(id)}/instructions`),
  decisions: (id: string, o: { status?: DecisionStatus; after?: string; limit?: number } = {}) => request<{ decisions: DecisionLogView[]; next: string | null }>('GET', `${projectBase(id)}/decisions${qs(o)}`),
  decision: (id: string, decisionId: string) => request<DecisionLogView>('GET', `${projectBase(id)}/decisions/${e(decisionId)}`),
  room: (id: string) => request<RoomAnswer>('GET', `${projectBase(id)}/room`),
  tasks: (id: string) => request<{ tasks: RoomTaskView[]; next: string | null }>('GET', `${projectBase(id)}/room/tasks?limit=100`),
  /** A conversation's latest messages (for citing a segment): only ones the host accepted can be cited. */
  messages: (id: string, conversationId: string) => request<{ messages: RoomMessageView[]; next: string | null }>('GET', `${projectBase(id)}/room/conversations/${e(conversationId)}/messages?limit=50`),
  /** Package W1: the shared documents this person can read (package 4E's list), to pick one to take a part of. */
  documents: (id: string) => request<{ docs: DocListEntry[] }>('GET', `${projectBase(id)}/docs`),
  /** Package W1: one document's text on this device, for choosing the part (the route that contributes reads it again itself). */
  documentText: (id: string, docId: string) => request<{ text: string | null; hash?: string }>('GET', `${projectBase(id)}/docs/${e(docId)}/text`),

  // changes
  contribute: (id: string, input: ContributeInput) => change<Written & { itemId: string }>('POST', `${K(id)}/items`, input),
  revise: (id: string, itemId: string, input: { expectedRevision: number; title?: string; text?: string; tags?: string[]; fromDocument?: { range: { from: number; to: number } | null }; requestKey?: string }) =>
    change<Written & { current: ItemView | null }>('POST', `${K(id)}/items/${e(itemId)}/revise`, input),
  withdraw: (id: string, itemId: string, requestKey?: string) => change<Written & { current: ItemView | null }>('POST', `${K(id)}/items/${e(itemId)}/withdraw`, requestKey ? { requestKey } : {}),
  createDraft: (id: string, input: DraftInput) => change<Written & { draftId: string }>('POST', `${K(id)}/drafts`, input),
  acceptDraft: (id: string, draftId: string, requestKey?: string) => change<Written & { current: DraftView | null }>('POST', `${K(id)}/drafts/${e(draftId)}/accept`, requestKey ? { requestKey } : {}),
  declineDraft: (id: string, draftId: string, requestKey?: string) => change<Written & { current: DraftView | null }>('POST', `${K(id)}/drafts/${e(draftId)}/decline`, requestKey ? { requestKey } : {}),
  setInstructions: (id: string, input: { scopeId: string; text: string; note: string; expectedVersion: number; requestKey?: string }) => change<Written & { current: InstructionsView | null }>('POST', `${K(id)}/instructions`, input),
  link: (id: string, decisionId: string, refs: KnowledgeRef[], on: boolean, requestKey?: string) =>
    change<Written & { current: DecisionLogView | null }>('POST', `${projectBase(id)}/decisions/${e(decisionId)}/links`, { refs, on, ...(requestKey ? { requestKey } : {}) }),
};

export type KnowledgeApi = typeof knowledgeApi;
