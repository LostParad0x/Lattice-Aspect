import { approvalToken, ApiError, request } from '../../api';
import type { DurabilityState } from '@shared/collab/protocol';
import type { RoomTaskView } from '@shared/collab/room';
import type { ProposalStatus, ReviewVerdict, SourceConflict, SourceProposalSummary, SourceProposalView } from '@shared/collab/source';
import type { z } from 'zod/v3';
import type { SOURCE_OPS } from '@shared/collab/source';

/**
 * The page's typed client over the source routes (package 4D, docs/collab/progress/4D.md: 18 routes under
 * /api/collab/projects/:id/source). Reads are the app's ordinary GETs; every change carries this start's approval token,
 * fetched once and fetched again after a 403, as 3A's client does. A refused change is never sent again by itself: the
 * caller decides, with the same request key, so a lost answer makes nothing twice.
 */
let token: string | undefined;
async function change<T>(url: string, data: unknown = {}): Promise<T> {
  if (!token) token = await approvalToken();
  try { return await request<T>('POST', url, data, { 'x-agentic-os-approval': token }); }
  catch (error) { if (error instanceof ApiError && error.status === 403) token = undefined; throw error; }
}
const e = encodeURIComponent;
const base = (id: string) => `/api/collab/projects/${e(id)}/source`;
const proposal = (id: string, pid: string) => `${base(id)}/proposals/${e(pid)}`;

type Ok<O extends keyof typeof SOURCE_OPS> = Extract<z.infer<(typeof SOURCE_OPS)[O]['result']>, { ok: true }>;
export type SourceStatus = Pick<Ok<'source.status'>, 'accepted' | 'settings' | 'checkout' | 'journal'> & { attached: boolean };
export type CheckoutState = NonNullable<SourceStatus['checkout']>;
export type AcceptedView = NonNullable<SourceStatus['accepted']>;
export interface Written { commandKey: string; durability: DurabilityState; code: string | null }
export interface ProposalsPage { proposals: SourceProposalSummary[]; next: string | null }
export interface DiffPage { rev: number; text: string; next: number | null; binary: number }
export interface FetchAnswer { commit: string; branch: string | null; worktree?: string | null; notes: string[] }
export type ProposalFrom = { kind: 'branch'; branch: string } | { kind: 'working' };
export interface ProposeInput { from: ProposalFrom; title: string; body: string; links?: { task: string | null; issue: string | null }; requestKey: string }
export interface ReviseInput { from: ProposalFrom; title?: string; body?: string; requestKey: string }
export type { ProposalStatus, ReviewVerdict, SourceConflict, SourceProposalSummary, SourceProposalView };

export const sourceApi = {
  // ---------------------------------------------------------------- reads
  status: (id: string) => request<SourceStatus>('GET', base(id)),
  proposals: (id: string, q: { status?: ProposalStatus; after?: string; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (q.status) qs.set('status', q.status);
    if (q.after) qs.set('after', q.after);
    if (q.limit) qs.set('limit', String(q.limit));
    const s = qs.toString();
    return request<ProposalsPage>('GET', `${base(id)}/proposals${s ? `?${s}` : ''}`);
  },
  proposal: (id: string, pid: string) => request<SourceProposalView>('GET', proposal(id, pid)),
  diff: (id: string, pid: string, rev: number, offset = 0) => request<DiffPage>('GET', `${proposal(id, pid)}/diff?rev=${rev}${offset ? `&offset=${offset}` : ''}`),
  /** The room's tasks (package 3B's read route), to link a proposal to one. */
  tasks: (id: string) => request<{ tasks: RoomTaskView[]; next: string | null }>('GET', `/api/collab/projects/${e(id)}/room/tasks`),

  // ---------------------------------------------------------------- changes
  init: (id: string, requestKey: string) => change<Written & { commit: string; tree: string; notes: string[] }>(`${base(id)}/init`, { requestKey }),
  propose: (id: string, input: ProposeInput) => change<Written & { proposalId: string; stale: boolean; notes: string[] }>(`${base(id)}/proposals`, input),
  revise: (id: string, pid: string, input: ReviseInput) => change<Written & { rev: number; stale: boolean; notes: string[] }>(`${proposal(id, pid)}/revise`, input),
  rebase: (id: string, pid: string, requestKey: string) => change<Written & { rev: number }>(`${proposal(id, pid)}/rebase`, { requestKey }),
  withdraw: (id: string, pid: string, requestKey: string) => change<Written>(`${proposal(id, pid)}/withdraw`, { requestKey }),
  review: (id: string, pid: string, input: { rev: number; verdict: ReviewVerdict; body: string; requestKey: string }) => change<Written>(`${proposal(id, pid)}/reviews`, input),
  comment: (id: string, pid: string, input: { body: string; at?: { rev: number; anchor: { path: string; line: number; side: 'old' | 'new' } }; replyTo?: string; requestKey: string }) => change<Written & { threadId: string }>(`${proposal(id, pid)}/comments`, input),
  resolve: (id: string, pid: string, threadId: string, resolved: boolean, requestKey: string) => change<Written>(`${proposal(id, pid)}/comments/${e(threadId)}/resolve`, { resolved, requestKey }),
  integrate: (id: string, pid: string, rev: number, requestKey: string) => change<Written & { commit: string }>(`${proposal(id, pid)}/integrate`, { rev, requestKey }),
  reject: (id: string, pid: string, reason: string, requestKey: string) => change<Written>(`${proposal(id, pid)}/reject`, { reason, requestKey }),
  fetchProposal: (id: string, pid: string, input: { rev?: number; branch: string; worktree?: string }) => change<FetchAnswer>(`${proposal(id, pid)}/fetch`, input),
  fetchAccepted: (id: string, branch?: string) => change<FetchAnswer>(`${base(id)}/accepted/fetch`, branch ? { branch } : {}),
  settings: (id: string, requiredApprovals: number, requestKey: string) => change<Written>(`${base(id)}/settings`, { requiredApprovals, requestKey }),
};

export type SourceApi = typeof sourceApi;
