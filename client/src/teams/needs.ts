import { request } from '../api';
import { sharedQuery, useShared } from '../queries/shared';
import type { NetworkRequest } from '@shared/network';

/**
 * What agents and Orchestrators ask the user (2026-10-11), for the global Needs-you list: network requests waiting for a
 * scope, and the Orchestrators' requests (wider permissions, resources, decisions). Polled lightly; nothing is decided here.
 */
export interface AgentNeeds { network: NetworkRequest[]; orchestrator: Array<{ id: string; teamId: string; teamName: string; title: string; kind: string; createdAt: string }> }
export const agentNeedsQuery = sharedQuery<AgentNeeds>(async () => {
  const [net, orch] = await Promise.all([request<{ requests: NetworkRequest[] }>('GET', '/api/managed/network/requests').catch(() => ({ requests: [] })), request<{ requests: AgentNeeds['orchestrator'] }>('GET', '/api/teams/needs').catch(() => ({ requests: [] }))]);
  return { network: net.requests, orchestrator: orch.requests };
}, () => 8000);
export function useAgentNeeds(visible = true) { return useShared(agentNeedsQuery, visible); }
