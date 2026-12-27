import { ApiError, approvalToken, request } from '../../api';
import type {
  BumpHostEpochResponse,
  DisconnectHostResponse,
  HeadlessHostCoordinatorStatus,
  HeadlessHostStatusResult,
  HeadlessHostsListResponse,
  HeadlessOperationRecord,
  PairHeadlessHostInput,
  PairHeadlessHostResponse,
  ReconnectHostInput,
  ReconnectHostResponse,
  RevokeHeadlessHostResponse,
  StopRemoteOperationResponse,
} from './types';

let cachedApproval: string | undefined;

async function postApproved<T>(url: string, body: unknown): Promise<T> {
  if (!cachedApproval) cachedApproval = await approvalToken();
  try {
    return await request<T>('POST', url, body, { 'x-agentic-os-approval': cachedApproval });
  } catch (err) {
    cachedApproval = undefined;
    throw err;
  }
}

export function resetHostsApprovalCache(): void {
  cachedApproval = undefined;
}

/**
 * Typed client for WP-6 loopback headless execution host routes (`server/headless-host/routes.ts`).
 * Read methods perform pure GET requests and never start, pair, disconnect, or revoke hosts.
 * Mutating methods always carry the current page's per-boot `x-agentic-os-approval` token.
 */
export const hostsApi = {
  async getStatus(): Promise<HeadlessHostStatusResult> {
    try {
      const status = await request<HeadlessHostCoordinatorStatus>('GET', '/api/headless-hosts/status');
      return { enabled: true, status };
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
        return {
          enabled: false,
          disabledReason: err.message || 'Running agents on another PC is turned off in Lattice Aspect.',
        };
      }
      throw err;
    }
  },

  async listHosts(): Promise<HeadlessHostsListResponse> {
    try {
      return await request<HeadlessHostsListResponse>('GET', '/api/headless-hosts');
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
        return { enabled: false, hosts: [], remoteInfraDeployed: false };
      }
      throw err;
    }
  },

  pairHost: (input: PairHeadlessHostInput) =>
    postApproved<PairHeadlessHostResponse>('/api/headless-hosts/pair', input),

  revokeHost: (hostId: string, reason: string) =>
    postApproved<RevokeHeadlessHostResponse>(
      `/api/headless-hosts/${encodeURIComponent(hostId)}/revoke`,
      { reason },
    ),

  bumpEpoch: (hostId: string) =>
    postApproved<BumpHostEpochResponse>(
      `/api/headless-hosts/${encodeURIComponent(hostId)}/bump-epoch`,
      {},
    ),

  disconnectHost: (hostId: string, reason?: string) =>
    postApproved<DisconnectHostResponse>(
      `/api/headless-hosts/${encodeURIComponent(hostId)}/disconnect`,
      reason ? { reason } : {},
    ),

  reconnectHost: (hostId: string, input?: ReconnectHostInput) => {
    const endpoint = input?.endpoint?.trim();
    const pairingKey = input?.pairingKey?.trim();
    const body: Record<string, unknown> = {};
    if (endpoint) body.endpoint = endpoint;
    if (pairingKey) body.pairingKey = pairingKey;
    if (input?.tokenTtlSeconds !== undefined) body.tokenTtlSeconds = input.tokenTtlSeconds;
    return postApproved<ReconnectHostResponse>(
      `/api/headless-hosts/${encodeURIComponent(hostId)}/reconnect`,
      body,
    );
  },

  getOperation: (operationId: string, sync = false) =>
    request<{ operation: HeadlessOperationRecord }>(
      'GET',
      `/api/headless-hosts/operations/${encodeURIComponent(operationId)}${sync ? '?sync=1' : ''}`,
    ),

  stopOperation: (operationId: string, reason?: string) =>
    postApproved<StopRemoteOperationResponse>(
      `/api/headless-hosts/operations/${encodeURIComponent(operationId)}/stop`,
      reason ? { reason } : {},
    ),

  pullArtifacts: (operationId: string) =>
    postApproved<{ artifacts: readonly unknown[] }>(
      `/api/headless-hosts/operations/${encodeURIComponent(operationId)}/pull-artifacts`,
      {},
    ),
};
