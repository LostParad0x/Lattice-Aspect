import { ApiError, approvalToken, request } from '../../api';
import type {
  ComputeConsumerKind,
  ComputeLeasePreview,
  ComputeUsageMeteringSnapshot,
} from '@shared/native-architecture-contracts';
import type {
  ComputeAllocationListItem,
  ComputeConsumerRunResponse,
  ComputePickerResponse,
  ComputePreviewInput,
  ComputeProvisionInput,
  ComputeProvisionResponse,
  ComputeStatusPayload,
  ComputeStatusResult,
  ComputeStopResponse,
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

export function resetComputeApprovalCache(): void {
  cachedApproval = undefined;
}

/**
 * Typed client for WP-7 ephemeral compute routes (`server/compute/routes.ts`).
 * Read methods perform pure GET requests and never provision, run, or stop allocations.
 * Mutating methods always carry the current page's per-boot `x-agentic-os-approval` token,
 * and `provisionAllocation` binds the single-use `approvalProposalToken` returned by `previewLease`.
 */
export const computeApi = {
  async getStatus(): Promise<ComputeStatusResult> {
    try {
      const payload = await request<ComputeStatusPayload>('GET', '/api/compute/status');
      return { enabled: true, payload };
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
        return {
          enabled: false,
          disabledReason: err.message || 'Ephemeral compute is switched off in Lattice Aspect.',
        };
      }
      throw err;
    }
  },

  async getPicker(consumer: ComputeConsumerKind): Promise<ComputePickerResponse> {
    try {
      return await request<ComputePickerResponse>(
        'GET',
        `/api/compute/picker?${new URLSearchParams({ consumer }).toString()}`,
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
        return {
          consumer,
          options: [
            {
              targetId: 'local',
              kind: 'local',
              displayName: consumer === 'creative-studio' ? 'Local ComfyUI' : 'Local AI Server',
              isStandIn: false,
              available: true,
            },
          ],
        };
      }
      throw err;
    }
  },

  async listAllocations(limit = 25): Promise<{ readonly allocations: readonly ComputeAllocationListItem[] }> {
    try {
      return await request<{ readonly allocations: readonly ComputeAllocationListItem[] }>(
        'GET',
        `/api/compute/allocations?limit=${encodeURIComponent(String(limit))}`,
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
        return { allocations: [] };
      }
      throw err;
    }
  },

  getMetering: (allocationId: string) =>
    request<{ readonly metering: ComputeUsageMeteringSnapshot }>(
      'GET',
      `/api/compute/allocations/${encodeURIComponent(allocationId)}/metering`,
    ),

  previewLease: (input: ComputePreviewInput) =>
    postApproved<ComputeLeasePreview>('/api/compute/preview', input),

  provisionAllocation: (input: ComputeProvisionInput) =>
    postApproved<ComputeProvisionResponse>('/api/compute/allocations', input),

  stopAllocation: (allocationId: string, reason = 'Stopped by owner') =>
    postApproved<ComputeStopResponse>(
      `/api/compute/allocations/${encodeURIComponent(allocationId)}/stop`,
      { reason },
    ),

  retryCleanup: (allocationId: string) =>
    postApproved<ComputeStopResponse>(
      `/api/compute/allocations/${encodeURIComponent(allocationId)}/retry-cleanup`,
      {},
    ),

  runCreativeStudio: (input: {
    readonly allocationId: string;
    readonly operationId: string;
    readonly recipeId: string;
    readonly promptSummary: string;
    readonly timeoutSeconds?: number;
  }) =>
    postApproved<ComputeConsumerRunResponse>('/api/compute/consumers/creative-studio/run', input),

  runLocalAiCockpit: (input: {
    readonly allocationId: string;
    readonly operationId: string;
    readonly modelRef: string;
    readonly taskKind: 'benchmark' | 'batch_inference' | 'eval';
    readonly timeoutSeconds?: number;
  }) =>
    postApproved<ComputeConsumerRunResponse>('/api/compute/consumers/local-ai-cockpit/run', input),
};
