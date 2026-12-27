import { approvalToken, request } from '../api';
import type { ClaudeStatusLineSetup, ConnectedUsageReport, CrewUsageReport, McpReadiness, ToolCatalog } from '@shared/platform';
import type { AgentScan, McpSetupRequest, McpSetupResult } from '@shared/agent-detect';
import type { UsageHistoryReport } from '@shared/usage-pace';
import type { UsageAnalytics } from '@shared/usage-analytics';
import type { TokenUsageReport } from '@shared/usage-tokens';
import type { StoredSignInProvider, StoredSignInReport } from '@shared/usage-signin';

/**
 * The unified platform's read models (ORION mission, 2026-10-24; shared/platform.ts): usage by crew member, Cursor's
 * checked state, the shared tool catalog and the remote agents' MCP readiness, and the agents on this computer. GETs,
 * except mcpSetup, which the person's click sends (a read-only credential, and the agent's config when they ask).
 */
export const platformApi = {
  usage: () => request<CrewUsageReport>('GET', '/api/platform/usage'),
  /** The statusLine entry to paste into Claude's own settings (shown with a copy button; nothing is edited). */
  claudeStatusLine: () => request<ClaudeStatusLineSetup>('GET', '/api/platform/usage/claude-statusline'),
  connectedUsage: () => request<ConnectedUsageReport>('GET', '/api/platform/usage/connected'),
  /** The kept readings and each window's pace (upgrade plan 3.5); days 0 asks for the pace alone. */
  usageHistory: (days = 0) => request<UsageHistoryReport>('GET', `/api/platform/usage/history?days=${days}`),
  /** The local owner's tracker and its daily fallback for older services. */
  usageAnalytics: async (previous?: UsageAnalytics): Promise<UsageAnalytics> => {
    const result = await request<UsageAnalytics | { unchanged: true }>('GET', '/api/platform/usage/analytics', undefined,
      previous?.revision ? { 'X-Usage-Revision': previous.revision } : undefined);
    if (!('unchanged' in result)) return result;
    if (!previous) throw new Error('Usage needs a fresh report.');
    return previous;
  },
  usageTokens: (days: number) => request<TokenUsageReport>('GET', `/api/platform/usage/tokens?days=${days}`),
  /** Live usage through each tool's own sign-in: each provider's switch and how its last ask went. */
  signIn: () => request<StoredSignInReport>('GET', '/api/platform/usage/signin'),
  /** Turns one provider's live reading on or off: a real action, confirmed with this start's approval token. */
  setSignIn: (provider: StoredSignInProvider, on: boolean, token: string) => request<StoredSignInReport>('POST', '/api/platform/usage/signin', { provider, on }, { 'x-agentic-os-approval': token }),
  tools: () => request<ToolCatalog>('GET', '/api/platform/tools'),
  mcpReadiness: () => request<McpReadiness>('GET', '/api/platform/mcp-readiness'),
  agentsDetected: () => request<AgentScan>('GET', '/api/platform/agents/detected'),
  /** It issues a gateway key, so it carries this start's approval token like every action that issues one (4b.3). */
  mcpSetup: async (agentId: string, input: McpSetupRequest) => request<McpSetupResult>('POST', `/api/platform/agents/${encodeURIComponent(agentId)}/mcp-setup`, input, { 'x-agentic-os-approval': await approvalToken() }),
};
