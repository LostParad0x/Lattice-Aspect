import type { Backend } from './unified.js';

/**
 * Network grants and requests (2026-10-11, server/agents/managed/network-grants.ts). A grant lets an agent whose network
 * is "Ask when needed" use the network within one scope: a task, a Team Run (until it ends) or the agent itself (until
 * revoked). One action is approved on its request and only audited. Grants are revocable and every use is audited.
 */
export type NetworkGrantScope = 'action' | 'task' | 'run' | 'agent';
export const GRANT_SCOPE_LABEL: Record<NetworkGrantScope, string> = { action: 'Once', task: 'This task', run: 'This Team Run', agent: 'This agent (saved)' };
export interface NetworkGrant {
  id: string; sessionId: string; provider: Backend; scope: Exclude<NetworkGrantScope, 'action'>;
  teamId?: string; taskId?: string; runId?: string;
  /** The request that led to it (informational): a host and the tool that asked. */
  host?: string; tool?: string; reason?: string;
  by: 'user'; createdAt: string; revokedAt?: string; revokedBy?: 'user' | 'system';
  uses: number; lastUsedAt?: string;
}
export interface NetworkRequest {
  id: string; sessionId: string; provider: Backend; reason: string; host?: string;
  teamId?: string; taskId?: string; runId?: string;
  /** Who asked: the agent's own request tool, its Orchestrator on its behalf, or the user. */
  via: 'tool' | 'orchestrator' | 'user';
  /** Only set by an explicit new Allow once decision. Old audit records never become authorizations. */
  nextTurn?: true;
  state: 'pending' | 'granted' | 'denied' | 'withdrawn'; createdAt: string; decidedAt?: string; scope?: NetworkGrantScope; grantId?: string;
}
/** mcp-enabled / mcp-removed (2026-10-13): MCP servers from the user's configuration named for or removed from an agent.
 * tools-enabled / tools-removed (2026-10-30): extra native tool groups (shared/tools.ts) switched on or off for it. */
export interface NetworkAudit { at: string; kind: 'granted' | 'used' | 'revoked' | 'requested' | 'denied' | 'withdrawn' | 'mcp-enabled' | 'mcp-removed' | 'tools-enabled' | 'tools-removed'; grantId?: string; requestId?: string; sessionId: string; scope?: string; detail: string }
export interface NetworkState { version: 1; grants: NetworkGrant[]; requests: NetworkRequest[]; audit: NetworkAudit[] }
/** One agent's network: its grants, its requests and the latest audit lines. */
export interface SessionNetwork { grants: NetworkGrant[]; requests: NetworkRequest[]; audit: NetworkAudit[] }
