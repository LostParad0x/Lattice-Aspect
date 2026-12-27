import { approvalToken, ApiError, request } from '../../api';
import type { DocBridgeView, DocCommandAnswer, DocConflictHunk, DocConflictSummary, DocDraftView, DocListEntry, DocSuggestionView, DocThreadView } from '@shared/collab/doc-live';

/**
 * The page's typed client for shared documents' routes (package 4E; server/collab/doc-routes/routes.ts). Reads are the
 * app's ordinary GETs; every change carries this start's approval token, fetched once and fetched again after a refusal,
 * as the rest of Shared projects does. A refused change is never sent again by itself. The live editor does not use these:
 * it has its own socket (live.ts), which takes the same token.
 */
let token: string | undefined;
/** This start's approval token, for the live socket too (dropped after a refusal, so a restart is noticed). */
export async function docToken(): Promise<string> {
  if (!token) token = await approvalToken();
  return token;
}
export function dropDocToken(): void { token = undefined; }

async function change<T>(url: string, data: unknown = {}): Promise<T> {
  const t = await docToken();
  try { return await request<T>('POST', url, data, { 'x-agentic-os-approval': t }); }
  catch (error) { if (error instanceof ApiError && error.status === 403) token = undefined; throw error; }
}
const e = encodeURIComponent;
const docs = (projectId: string) => `/api/collab/projects/${e(projectId)}/docs`;

export const newDocKey = (): string => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`);

export const docsApi = {
  list: (p: string) => request<{ docs: DocListEntry[] }>('GET', docs(p)),
  create: (p: string, input: { path: string; text?: string; requestKey: string }) => change<DocCommandAnswer & { docId: string }>(docs(p), input),
  rename: (p: string, docId: string, path: string) => change<DocCommandAnswer>(`${docs(p)}/${e(docId)}/rename`, { path }),
  remove: (p: string, docId: string) => change<DocCommandAnswer>(`${docs(p)}/${e(docId)}/delete`, {}),
  restore: (p: string, docId: string) => change<DocCommandAnswer>(`${docs(p)}/${e(docId)}/restore`, {}),
  checkpoint: (p: string, docId: string) => change<DocCommandAnswer & { checkpointId: string; textHash: string; seq: number }>(`${docs(p)}/${e(docId)}/checkpoint`, {}),

  comments: (p: string, docId: string) => request<{ threads: DocThreadView[]; suggestions: DocSuggestionView[] }>('GET', `${docs(p)}/${e(docId)}/comments`),
  comment: (p: string, docId: string, input: { from: number; to: number; body: string; replyTo?: string }) => change<DocCommandAnswer>(`${docs(p)}/${e(docId)}/comments`, input),
  resolveThread: (p: string, docId: string, threadId: string, resolved: boolean) => change<DocCommandAnswer>(`${docs(p)}/${e(docId)}/comments/${e(threadId)}/resolve`, { resolved }),
  suggest: (p: string, docId: string, input: { from: number; to: number; replacement: string; note?: string }) => change<DocCommandAnswer>(`${docs(p)}/${e(docId)}/suggestions`, input),
  decide: (p: string, docId: string, suggestionId: string, decision: 'accepted' | 'declined' | 'withdrawn') => change<DocCommandAnswer & { applied: boolean }>(`${docs(p)}/${e(docId)}/suggestions/${e(suggestionId)}/decide`, { decision }),

  drafts: (p: string) => request<{ drafts: DocDraftView[] }>('GET', `${docs(p)}/drafts`),
  draftText: (p: string, draftId: string) => request<{ text: string | null; length: number; cut: boolean }>('GET', `${docs(p)}/drafts/${e(draftId)}/text`),
  resolveDraft: (p: string, draftId: string, choice: 'restore' | 'reapply' | 'discard') => change<{ done: boolean; code: string | null }>(`${docs(p)}/drafts/${e(draftId)}/resolve`, { choice }),

  bridge: (p: string) => request<DocBridgeView>('GET', `${docs(p)}/bridge`),
  attach: (p: string, root?: string) => change<{ status: string; reason: string | null; root: string }>(`${docs(p)}/bridge/attach`, root ? { root } : {}),
  detach: (p: string) => change<{ detached: boolean }>(`${docs(p)}/bridge/detach`, {}),
  resume: (p: string, acceptRoot: boolean) => change<{ status: string }>(`${docs(p)}/bridge/resume`, { acceptRoot }),
  resolveFile: (p: string, path: string, choice: 'keep-mine-as-proposal' | 'take-project-keep-side-file' | 'decide-later') => change<{ state: string | null }>(`${docs(p)}/bridge/resolve`, { path, choice }),

  conflicts: (p: string) => request<{ conflicts: DocConflictSummary[] }>('GET', `${docs(p)}/conflicts`),
  conflict: (p: string, conflictId: string) => request<{ conflict: DocConflictSummary; hunks: DocConflictHunk[]; moreHunks: number }>('GET', `${docs(p)}/conflicts/${e(conflictId)}`),
  resolveConflict: (p: string, conflictId: string, choice: 'take-current' | 'take-proposed' | 'keep-both' | 'save-draft' | 'withdraw') => change<{ status: string; code: string | null; draftId: string | null }>(`${docs(p)}/conflicts/${e(conflictId)}/resolve`, { choice }),
};
