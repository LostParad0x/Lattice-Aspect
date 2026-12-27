import type { Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ComputeConsumerKindSchema } from '../../shared/native-architecture-contracts.js';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { sameKey } from '../lib/page-key.js';
import { COLAB_FEASIBILITY_RECORD } from './colab-feasibility.js';
import {
  ComputeAllocationError,
  formatComputeAllocationStateLabel,
  type ComputeAllocationManager,
} from './manager.js';

class ComputeRouteError extends Error {
  readonly code: string;
  readonly status: ContentfulStatusCode;

  constructor(message: string, code: string, status: ContentfulStatusCode) {
    super(message);
    this.name = 'ComputeRouteError';
    this.code = code;
    this.status = status;
  }
}

const COMPUTE_ERROR_STATUS: Record<ComputeAllocationError['code'], ContentfulStatusCode> = {
  INVALID_INPUT: 400,
  CURSOR_RETIRED: 400,
  PROVIDER_BANNED: 403,
  UNSAFE_PATH: 400,
  TTL_EXCEEDED: 400,
  BUDGET_EXCEEDED: 400,
  AMBIENT_CREDENTIALS_FORBIDDEN: 403,
  OWNER_APPROVAL_REQUIRED: 403,
  OWNER_APPROVAL_DENIED: 403,
  NOT_FOUND: 404,
  PROVIDER_NOT_FOUND: 404,
  INVALID_STATE: 409,
  ALLOCATION_EXPIRED: 409,
  SUSPEND_UNSUPPORTED: 400,
  ARTIFACT_HASH_MISMATCH: 422,
  ARTIFACT_SIZE_EXCEEDED: 413,
  PROVIDER_UNAVAILABLE: 503,
  PROVISION_FAILED: 502,
  JOB_FAILED: 502,
};

function respondComputeError(c: Context, error: unknown): Response {
  if (error instanceof ComputeRouteError) {
    return c.json({ error: error.message, code: error.code }, error.status);
  }
  if (error instanceof ComputeAllocationError) {
    return c.json(
      { error: error.message, code: error.code },
      COMPUTE_ERROR_STATUS[error.code] ?? 400,
    );
  }
  return c.json({ error: error instanceof Error ? error.message : String(error), code: 'INTERNAL_ERROR' }, 500);
}

async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  const parsed: unknown = await c.req.json().catch(() => undefined);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ComputeRouteError('Send a JSON object.', 'BAD_REQUEST', 400);
  }
  return parsed as Record<string, unknown>;
}

function parseComputeLeasePayload(body: Record<string, unknown>): {
  readonly driverId: string;
  readonly ttlSeconds: number;
  readonly maxDurationMs?: number;
  readonly budgetCapUsd: number;
  readonly projectId?: string;
  readonly requestedBySessionId?: string;
  readonly mountAmbientVault?: boolean;
  readonly mountAmbientSsh?: boolean;
  readonly mountSecretStore?: boolean;
  readonly mountAllowlist?: readonly string[];
  readonly mounts?: readonly string[];
  readonly spec?: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, string>>;
} {
  const hasDriverId = typeof body.driverId === 'string' && body.driverId.trim().length > 0;
  const hasProvider = typeof body.provider === 'string' && body.provider.trim().length > 0;
  if (hasDriverId && hasProvider && String(body.driverId).trim() !== String(body.provider).trim()) {
    throw new ComputeRouteError('driverId and provider must match when both are provided.', 'INVALID_INPUT', 400);
  }
  const driverId = hasDriverId ? String(body.driverId) : (hasProvider ? String(body.provider) : '');

  const hasBudgetCapUsd = body.budgetCapUsd !== undefined;
  const hasBudgetCap = body.budgetCap !== undefined;
  const budgetCapUsd = hasBudgetCapUsd ? Number(body.budgetCapUsd) : Number(body.budgetCap);
  if (hasBudgetCapUsd && hasBudgetCap && Math.abs(Number(body.budgetCapUsd) - Number(body.budgetCap)) > 1e-9) {
    throw new ComputeRouteError('budgetCapUsd and budgetCap must match when both are provided.', 'INVALID_INPUT', 400);
  }

  const hasTtl = body.ttlSeconds !== undefined;
  const hasMaxDurationMs = body.maxDurationMs !== undefined;
  let ttlSeconds: number;
  let maxDurationMs: number | undefined;
  if (hasMaxDurationMs) {
    const parsedMs = Number(body.maxDurationMs);
    if (!Number.isInteger(parsedMs) || parsedMs < 1000 || parsedMs % 1000 !== 0) {
      throw new ComputeRouteError('maxDurationMs must be a positive integer multiple of 1000 ms.', 'INVALID_INPUT', 400);
    }
    maxDurationMs = parsedMs;
    ttlSeconds = hasTtl ? Number(body.ttlSeconds) : parsedMs / 1000;
    if (hasTtl && ttlSeconds * 1000 !== parsedMs) {
      throw new ComputeRouteError('ttlSeconds * 1000 must match maxDurationMs.', 'INVALID_INPUT', 400);
    }
  } else {
    ttlSeconds = Number(body.ttlSeconds);
  }

  let spec: Readonly<Record<string, unknown>> | undefined;
  if (body.spec !== undefined) {
    if (!body.spec || typeof body.spec !== 'object' || Array.isArray(body.spec)) {
      throw new ComputeRouteError('spec must be a JSON object when provided.', 'INVALID_INPUT', 400);
    }
    spec = body.spec as Record<string, unknown>;
  }

  return {
    driverId,
    ttlSeconds,
    ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
    budgetCapUsd,
    ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
    ...(typeof body.requestedBySessionId === 'string' ? { requestedBySessionId: body.requestedBySessionId } : {}),
    ...(body.mountAmbientVault === true ? { mountAmbientVault: true } : {}),
    ...(body.mountAmbientSsh === true ? { mountAmbientSsh: true } : {}),
    ...(body.mountSecretStore === true ? { mountSecretStore: true } : {}),
    ...(Array.isArray(body.mountAllowlist) ? { mountAllowlist: body.mountAllowlist.map(String) } : {}),
    ...(Array.isArray(body.mounts) ? { mounts: body.mounts.map(String) } : {}),
    ...(spec !== undefined ? { spec } : {}),
    ...(body.env && typeof body.env === 'object' && !Array.isArray(body.env)
      ? { env: body.env as Record<string, string> }
      : {}),
  };
}

/**
 * Loopback page-key-guarded WP-7 ephemeral compute routes (`/api/compute/*`).
 *
 * Security & gating invariants:
 * - Mounted under `/api/*`, so `hostGuard` (127.0.0.1 only) and `originGuard` (page key on every read & write) apply automatically.
 * - Strictly gated behind `LATTICE_NATIVE_COMPUTE` (OFF by default in both v1 and v2): answers `404 COMPUTE_OFF` while OFF.
 * - Every POST enforces `trustedOrigin` + per-boot `x-agentic-os-approval`.
 * - Provisioning (`POST /api/compute/allocations`) enforces **owner-page single-use UI approval gating**:
 *   trusted `Origin` + per-boot `x-agentic-os-approval` + a single-use `approvalProposalToken` from `POST /api/compute/preview`
 *   bound to the exact `{ provider, spec, maxDurationMs, budgetCap, mountAllowlist }` (not OS-level hardware click attestation).
 */
export function registerComputeRoutes(api: Hono, ctx: AppContext): void {
  const requireCompute = (): ComputeAllocationManager => {
    if (!ctx.nativeHosts?.flags.compute || !ctx.nativeHosts.computeManager) {
      throw new ComputeRouteError('Rented computers are turned off on this PC (LATTICE_NATIVE_COMPUTE).', 'COMPUTE_OFF', 404);
    }
    return ctx.nativeHosts.computeManager;
  };

  const requireConsumers = () => {
    requireCompute();
    const bridge = ctx.nativeHosts?.computeConsumers;
    if (!bridge || !bridge.isEnabled()) {
      throw new ComputeRouteError('Ephemeral compute consumers are switched off (LATTICE_NATIVE_COMPUTE).', 'COMPUTE_OFF', 404);
    }
    return bridge;
  };

  const wrap = (fn: (c: Context) => Promise<Response> | Response, mutate = false) => async (c: Context) => {
    try {
      if (mutate) {
        if (
          !trustedOrigin(c, c.req.header('origin'))
          || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)
        ) {
          throw new ComputeRouteError(
            'This action requires the current Lattice Aspect page. Reload after a service restart.',
            'FORBIDDEN',
            403,
          );
        }
      }
      return await fn(c);
    } catch (error) {
      return respondComputeError(c, error);
    }
  };

  api.get('/compute/status', wrap(async (c) => {
    const manager = requireCompute();
    const providers = await manager.listProviderCapabilities();
    return c.json({
      status: manager.getStatusSummary(),
      providers,
      colabFeasibility: COLAB_FEASIBILITY_RECORD,
      activeTimerCount: manager.getActiveTimerCount(),
    });
  }));

  api.get('/compute/picker', wrap(async (c) => {
    const bridge = requireConsumers();
    const rawConsumer = c.req.query('consumer') ?? 'creative-studio';
    const parsed = ComputeConsumerKindSchema.safeParse(rawConsumer);
    if (!parsed.success) {
      throw new ComputeRouteError('consumer must be creative-studio or local-ai-cockpit', 'INVALID_INPUT', 400);
    }
    const options = await bridge.listComputeOptions(parsed.data);
    return c.json({ consumer: parsed.data, options });
  }));

  api.get('/compute/allocations', wrap((c) => {
    const manager = requireCompute();
    const rawLimit = Number(c.req.query('limit') ?? '25');
    const items = manager.listAllocations(Number.isFinite(rawLimit) ? rawLimit : 25).map((item) => ({
      ...item,
      displayState: formatComputeAllocationStateLabel(item.state),
    }));
    return c.json({ allocations: items });
  }));

  api.get('/compute/allocations/:id/metering', wrap(async (c) => {
    const manager = requireCompute();
    const id = c.req.param('id') ?? '';
    const metering = await manager.meterAllocation(id);
    return c.json({ metering });
  }));

  api.get('/compute/allocations/:id/events', wrap((c) => {
    const manager = requireCompute();
    const id = c.req.param('id') ?? '';
    const alloc = manager.getAllocation(id);
    if (!alloc) {
      throw new ComputeRouteError(`Compute allocation not found: ${id}`, 'NOT_FOUND', 404);
    }
    return c.json({
      allocationId: id,
      state: alloc.state,
      displayState: formatComputeAllocationStateLabel(alloc.state),
      events: manager.getEvents(id),
    });
  }));

  api.post('/compute/preview', wrap(async (c) => {
    const manager = requireCompute();
    const body = await readJsonObject(c);
    const leasePayload = parseComputeLeasePayload(body);
    const preview = await manager.previewLease(leasePayload, { issueApprovalProposal: true });
    return c.json(preview);
  }, true));

  api.post('/compute/allocations', wrap(async (c) => {
    const manager = requireCompute();
    const body = await readJsonObject(c);
    const leasePayload = parseComputeLeasePayload(body);
    const approvalHeader = c.req.header('x-agentic-os-approval') ?? '';
    const approvalProposalToken = typeof body.approvalProposalToken === 'string'
      ? body.approvalProposalToken
      : undefined;

    const allocation = await manager.provisionAllocation(
      {
        ...leasePayload,
        ownerApprovalId: approvalHeader,
        ...(approvalProposalToken !== undefined ? { approvalProposalToken } : {}),
      },
      { requireOwnerApprovalProposal: true },
    );
    const metering = await manager.meterAllocation(allocation.id);
    return c.json(
      {
        allocation: {
          id: allocation.id,
          projectId: allocation.projectId,
          driverId: allocation.driverId,
          state: allocation.state,
          displayState: formatComputeAllocationStateLabel(allocation.state),
          ttlSeconds: allocation.ttlSeconds,
          budgetCapUsd: allocation.budgetCapUsd,
          ambientCredentialsMounted: 0,
          createdAt: allocation.createdAt,
          expiresAt: allocation.expiresAt,
          updatedAt: allocation.updatedAt,
        },
        metering,
      },
      201,
    );
  }, true));

  api.post('/compute/allocations/:id/jobs', wrap(async (c) => {
    const manager = requireCompute();
    const id = c.req.param('id') ?? '';
    const body = await readJsonObject(c);
    const files = Array.isArray(body.files)
      ? body.files.map((item) => {
          const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
          return {
            relativePath: String(obj.relativePath ?? ''),
            sha256: String(obj.sha256 ?? ''),
            sizeBytes: Number(obj.sizeBytes),
          };
        })
      : [];
    const job = await manager.submitJob(id, {
      operationId: String(body.operationId ?? ''),
      command: String(body.command ?? ''),
      args: Array.isArray(body.args) ? body.args.map(String) : [],
      files,
      timeoutSeconds: Number(body.timeoutSeconds ?? 60),
      ...(Array.isArray(body.mountAllowlist) ? { mountAllowlist: body.mountAllowlist.map(String) } : {}),
      ...(Array.isArray(body.mounts) ? { mounts: body.mounts.map(String) } : {}),
      ...(body.env && typeof body.env === 'object' && !Array.isArray(body.env)
        ? { env: body.env as Record<string, string> }
        : {}),
    });
    const metering = await manager.meterAllocation(id);
    return c.json({ job, metering });
  }, true));

  api.post('/compute/allocations/:id/artifacts/:operationId/pull', wrap(async (c) => {
    const manager = requireCompute();
    const id = c.req.param('id') ?? '';
    const operationId = c.req.param('operationId') ?? '';
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const expectedSha256ByPath = body.expectedSha256ByPath && typeof body.expectedSha256ByPath === 'object' && !Array.isArray(body.expectedSha256ByPath)
      ? (body.expectedSha256ByPath as Record<string, string>)
      : undefined;
    const pulled = await manager.pullArtifacts(id, operationId, {
      ...(expectedSha256ByPath ? { expectedSha256ByPath } : {}),
    });
    return c.json({
      artifacts: pulled.map((item) => ({
        id: item.record.id,
        kind: item.record.kind,
        relativePath: item.record.relativePath,
        sha256: item.record.sha256,
        sizeBytes: item.record.sizeBytes,
        mediaType: item.record.mediaType,
        verified: true,
      })),
    });
  }, true));

  api.post('/compute/allocations/:id/stop', wrap(async (c) => {
    const manager = requireCompute();
    const id = c.req.param('id') ?? '';
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'Stopped by owner';
    const allocation = await manager.stopAllocation(id, reason);
    return c.json({
      allocation: {
        id: allocation.id,
        driverId: allocation.driverId,
        state: allocation.state,
        displayState: formatComputeAllocationStateLabel(allocation.state),
        updatedAt: allocation.updatedAt,
      },
    });
  }, true));

  api.post('/compute/allocations/:id/retry-cleanup', wrap(async (c) => {
    const manager = requireCompute();
    const id = c.req.param('id') ?? '';
    const allocation = await manager.retryUncertainCleanup(id);
    return c.json({
      allocation: {
        id: allocation.id,
        driverId: allocation.driverId,
        state: allocation.state,
        displayState: formatComputeAllocationStateLabel(allocation.state),
        updatedAt: allocation.updatedAt,
      },
    });
  }, true));

  api.post('/compute/consumers/creative-studio/run', wrap(async (c) => {
    const studio = requireConsumers().createCreativeStudioConsumer();
    const body = await readJsonObject(c);
    const result = await studio.runRecipeOnAllocation({
      allocationId: String(body.allocationId ?? ''),
      operationId: String(body.operationId ?? ''),
      recipeId: String(body.recipeId ?? ''),
      promptSummary: String(body.promptSummary ?? ''),
      ...(typeof body.timeoutSeconds === 'number' ? { timeoutSeconds: body.timeoutSeconds } : {}),
    });
    return c.json({
      job: result.job,
      artifacts: result.artifacts.map((item) => ({
        id: item.record.id,
        relativePath: item.record.relativePath,
        sha256: item.record.sha256,
        sizeBytes: item.record.sizeBytes,
        mediaType: item.record.mediaType,
        verified: true,
      })),
      metering: result.metering,
    });
  }, true));

  api.post('/compute/consumers/local-ai-cockpit/run', wrap(async (c) => {
    const cockpit = requireConsumers().createLocalAiCockpitConsumer();
    const body = await readJsonObject(c);
    const taskKind = body.taskKind === 'benchmark' || body.taskKind === 'batch_inference' || body.taskKind === 'eval'
      ? body.taskKind
      : 'eval';
    const result = await cockpit.runInferenceTaskOnAllocation({
      allocationId: String(body.allocationId ?? ''),
      operationId: String(body.operationId ?? ''),
      modelRef: String(body.modelRef ?? ''),
      taskKind,
      ...(typeof body.timeoutSeconds === 'number' ? { timeoutSeconds: body.timeoutSeconds } : {}),
    });
    return c.json({
      job: result.job,
      artifacts: result.artifacts.map((item) => ({
        id: item.record.id,
        relativePath: item.record.relativePath,
        sha256: item.record.sha256,
        sizeBytes: item.record.sizeBytes,
        mediaType: item.record.mediaType,
        verified: true,
      })),
      metering: result.metering,
    });
  }, true));
}
