import { approvalToken, request } from '../api';
import type { MemoryProposal } from '@shared/types';
import type { VaultApproval, VaultChangesView, VaultDiff, VaultDiscard, VaultGitState, VaultHistoryEntry } from '@shared/vault-changes';

/**
 * Vault changes' calls (server/vault/changes-routes.ts). Reads hold the page key (the cookie the page has); every change
 * also carries this start's approval token, fetched when first needed and dropped on any refusal, as Memory review does.
 */
let token: string | undefined;
async function owned<T>(url: string, body: unknown = {}): Promise<T> {
  if (!token) token = await approvalToken();
  try { return await request<T>('POST', url, body, { 'x-agentic-os-approval': token }); }
  catch (error) { token = undefined; throw error; }
}
const q = (o: Record<string, string | undefined>) => { const s = new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => !!e[1])).toString(); return s ? `?${s}` : ''; };

export const vaultChangesApi = {
  view: () => request<VaultChangesView>('GET', '/api/vault/changes'),
  git: () => request<VaultGitState>('GET', '/api/vault/changes/git'),
  history: () => request<{ entries: VaultHistoryEntry[] }>('GET', '/api/vault/changes/history'),
  noteDiff: (path: string) => request<VaultDiff>('GET', `/api/vault/changes/note${q({ path })}`),
  changeDiff: (id: string) => request<VaultDiff>('GET', `/api/vault/changes/${encodeURIComponent(id)}`),
  entryDiff: (id: string, path?: string) => request<VaultDiff>('GET', `/api/vault/changes/history/${encodeURIComponent(id)}${q({ path })}`),
  approve: (notes: Array<{ path: string; hash: string | null; changes: string[] }>, summary: string, description?: string) => owned<{ approval: VaultApproval; warning?: string }>('/api/vault/changes/approve', { notes, summary, ...(description ? { description } : {}) }),
  commitAgain: (id: string) => owned<{ approval: VaultApproval; warning?: string }>(`/api/vault/changes/approvals/${encodeURIComponent(id)}/commit`),
  discard: (path: string, hash: string | null, changes: string[]) => owned<{ discard: VaultDiscard; warning?: string }>('/api/vault/changes/discard', { path, hash, changes }),
  discardApproved: (id: string, path: string) => owned<{ discard: VaultDiscard; warning?: string }>(`/api/vault/changes/history/${encodeURIComponent(id)}/discard`, { path }),
  // the tip he was shown goes with it, to compare only: the server refuses when commits were made since
  push: (tip?: string) => owned<{ ok: boolean; message: string; signIn?: boolean; moved?: true }>('/api/vault/changes/push', tip ? { tip } : {}),
  finishIndex: (id: string) => owned<{ approval: VaultApproval; left: Array<{ path: string; why: string }> }>(`/api/vault/changes/approvals/${encodeURIComponent(id)}/index`),
  apply: (id: string) => owned<{ proposal: MemoryProposal }>(`/api/vault/changes/proposals/${encodeURIComponent(id)}/apply`),
  reject: (id: string) => owned<MemoryProposal>(`/api/vault/changes/proposals/${encodeURIComponent(id)}/reject`),
  rebase: (id: string) => owned<MemoryProposal>(`/api/vault/changes/proposals/${encodeURIComponent(id)}/rebase`),
};
