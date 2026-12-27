import { approvalToken, request } from '../api';
import type { ConnectionLevel, Grant, GrantInput, GrantView } from '@shared/trust';
import type { WritebackMode, WritebackStatus } from '@shared/types';

/**
 * The trust model's routes as the page uses them (server/trust/routes.ts, docs/TRUST-MODEL.md). Giving and withdrawing a
 * grant are the owner's own acts: each carries this start's approval token, like every confirmation. A refused change is
 * never replayed; a fresh token applies only to the next deliberate click.
 */
export interface TrustStatusView {
  schemaVersion: number;
  defaults: { actions: string[]; areas: string };
  grants: GrantView[];
  /** The grants file is a newer build's: nothing is granted from it and no grant can be changed. */
  unavailable?: string;
  recovery?: string;
  unsaved?: string;
  /** What each agent and assistant may use (4b.5): each assistant's level the owner set, each MCP server's tools marked as reading. */
  connections?: { assistants: Record<string, { level: ConnectionLevel; setAt: string }>; reads: Record<string, { tools: string[]; setAt: string }>; unavailable?: string; recovery?: string; unsaved?: string };
}

let approval: string | undefined;
async function approved<T>(url: string, data?: unknown): Promise<T> {
  if (!approval) approval = await approvalToken();
  try { return await request<T>('POST', url, data ?? {}, { 'x-agentic-os-approval': approval }); }
  catch (error) { approval = undefined; throw error; }
}

export const trustApi = {
  status: () => request<TrustStatusView>('GET', '/api/trust/grants'),
  give: (input: GrantInput) => approved<Grant>('/api/trust/grants', input),
  withdraw: (id: string) => approved<Grant>(`/api/trust/grants/${encodeURIComponent(id)}/withdraw`),
  /** The owner's standing choice for his agents' proposed changes (2026-11-10): wait for his approval, or apply at once. */
  writeback: () => request<WritebackStatus>('GET', '/api/trust/writeback'),
  setWriteback: (mode: WritebackMode) => approved<WritebackStatus>('/api/trust/writeback', { mode }),
  /** What each assistant may do through its key (upgrade plan 4b.5): off, read, or act (read and act, as its key allows). */
  setAssistantLevel: (clientId: string, level: ConnectionLevel) => approved<unknown>('/api/trust/connections/assistant', { clientId, level }),
  /** The tools of one MCP server (mcp:<runtime>:<name>) that only read: what an agent holding it to reading may call. */
  setMcpReads: (id: string, tools: string[]) => approved<unknown>('/api/trust/connections/mcp-reads', { id, tools }),
};
