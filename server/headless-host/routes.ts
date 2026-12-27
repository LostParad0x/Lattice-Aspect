import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { HeadlessHostTransportSchema } from '../../shared/native-architecture-contracts.js';
import { redactSecrets } from '../agents/redact.js';
import { coded } from '../lib/http.js';
import type { NativeHostsManager } from '../native-hosts/manager.js';
import { HeadlessHostAllowlistError } from './allowlist.js';
import type { HeadlessHostCoordinator } from './coordinator.js';
import { HeadlessHostRegistryError } from './pairing.js';
import { HeadlessExecutionHostError } from './runner.js';
import { HeadlessHostTransportError } from './transport.js';

export type HeadlessHostNativeHostsLike = Pick<NativeHostsManager, 'flags' | 'headlessHostCoordinator'>;

export interface HeadlessHostRoutesDeps {
  readonly getNativeHosts: () => HeadlessHostNativeHostsLike | undefined;
  readonly requireApproval: (c: Context) => void;
}

const pairBodySchema = z.object({
  hostId: z.string().trim().min(1).max(160).optional(),
  label: z.string().trim().min(1).max(120),
  endpoint: z.string().trim().min(1).max(256),
  pairingKey: z.string().trim().min(1).max(512),
  allowedRoots: z.array(z.string().trim().min(1).max(1024)).min(1).max(32),
  remotePlatform: z.enum(['linux', 'darwin', 'win32']).optional(),
  transport: HeadlessHostTransportSchema.optional(),
  tokenTtlSeconds: z.number().int().min(1).max(7 * 24 * 60 * 60).optional(),
}).strict();

const revokeBodySchema = z.object({
  reason: z.string().trim().min(1).max(400),
}).strict();

const disconnectBodySchema = z.object({
  reason: z.string().trim().min(1).max(400).optional(),
}).strict();

const stopBodySchema = z.object({
  reason: z.string().trim().min(1).max(400).optional(),
}).strict();

const reconnectBodySchema = z.object({
  endpoint: z.string().trim().min(1).max(256).optional(),
  pairingKey: z.string().trim().min(1).max(512).optional(),
  tokenTtlSeconds: z.number().int().min(1).max(7 * 24 * 60 * 60).optional(),
}).strict();

const submitOpBodySchema = z.object({
  operationId: z.string().trim().min(1).max(160),
  orderingScope: z.string().trim().min(1).max(200),
  provider: z.string().trim().min(1).max(64),
  worktreePath: z.string().trim().min(1).max(2048),
  cwd: z.string().trim().min(1).max(2048).optional(),
  fencingEpoch: z.number().int().min(1).optional(),
  mutating: z.boolean().optional(),
  env: z.record(z.string(), z.string().optional()).optional(),
  mounts: z.array(z.union([
    z.string().min(1),
    z.object({
      source: z.string().optional(),
      target: z.string().optional(),
      kind: z.string().optional(),
    }).strict(),
  ])).optional(),
  payload: z.unknown().optional(),
}).strict();

async function parseJsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw coded('The app couldn’t read this request. Check that it’s valid JSON.', 'INVALID_INPUT');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
    throw coded(`Validation failed: ${detail}`, 'INVALID_INPUT');
  }
  return parsed.data;
}

async function parseOptionalJsonBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let text: string;
  try {
    text = (await c.req.text()).trim();
  } catch {
    text = '';
  }
  let raw: unknown = {};
  if (text) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw coded('The app couldn’t read this request. Check that it’s valid JSON.', 'INVALID_INPUT');
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
    throw coded(`Validation failed: ${detail}`, 'INVALID_INPUT');
  }
  return parsed.data;
}

function assertLoopbackListener(c: Context): void {
  if (c.get('listener')?.door) {
    throw coded('Headless hosts only work on this PC, not through remote access.', 'FORBIDDEN');
  }
}

function requireCoordinator(deps: HeadlessHostRoutesDeps): HeadlessHostCoordinator {
  const hosts = deps.getNativeHosts();
  if (!hosts?.flags.headlessHost || !hosts.headlessHostCoordinator) {
    throw coded('Running work on a separate host is turned off in Lattice Aspect.', 'HEADLESS_HOST_OFF');
  }
  return hosts.headlessHostCoordinator;
}

function respondHeadlessHostError(c: Context, err: unknown) {
  let status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 503 = 500;
  let code = 'INTERNAL_ERROR';

  if (err instanceof HeadlessHostAllowlistError) {
    status = 403;
    code = err.code;
  } else if (err instanceof HeadlessHostRegistryError) {
    code = err.code;
    if (err.code === 'HOST_NOT_FOUND' || err.code === 'CHALLENGE_NOT_FOUND') status = 404;
    else if (err.code === 'STALE_FENCING_EPOCH' || err.code === 'KEY_FINGERPRINT_CONFLICT') status = 409;
    else if (err.code === 'RECOVERY_VAULT_UNAVAILABLE') status = 503;
    else if (
      err.code === 'HOST_REVOKED'
      || err.code === 'HOST_NOT_PAIRED'
      || err.code === 'HOST_IDENTITY_MISMATCH'
      || err.code === 'SIGNATURE_INVALID'
      || err.code === 'TOKEN_INVALID'
      || err.code === 'TOKEN_EXPIRED'
      || err.code === 'TOKEN_REVOKED'
      || err.code === 'TOKEN_SCOPE_DENIED'
    ) {
      status = 403;
    } else {
      status = 400;
    }
  } else if (err instanceof HeadlessExecutionHostError) {
    code = err.code;
    if (err.code === 'OPERATION_NOT_FOUND') status = 404;
    else if (
      err.code === 'HOST_UNCERTAIN_UNREACHABLE'
      || err.code === 'STALE_FENCING_EPOCH'
      || err.code === 'FENCING_EPOCH_MISMATCH'
      || err.code === 'DUPLICATE_OPERATION'
      || err.code === 'ARTIFACT_ID_CONFLICT'
    ) {
      status = 409;
    } else if (err.code === 'TOKEN_HOST_MISMATCH') {
      status = 403;
    } else {
      status = 400;
    }
  } else if (err instanceof HeadlessHostTransportError) {
    code = err.remoteCode ?? err.code;
    if (err.code === 'NON_LOOPBACK_FORBIDDEN') status = 403;
    else if (err.code === 'TRANSPORT_UNREACHABLE' || err.code === 'TRANSPORT_TIMEOUT') status = 503;
    else if (err.code === 'REMOTE_HTTP_ERROR' && err.statusCode) {
      if (
        err.statusCode === 400
        || err.statusCode === 401
        || err.statusCode === 403
        || err.statusCode === 404
        || err.statusCode === 409
        || err.statusCode === 413
        || err.statusCode === 429
      ) {
        status = err.statusCode;
      } else {
        status = 503;
      }
    } else {
      status = 400;
    }
  } else if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    code = (err as { code: string }).code;
    if (code === 'HEADLESS_HOST_OFF' || code === 'NOT_FOUND') status = 404;
    else if (code === 'FORBIDDEN') status = 403;
    else if (code === 'INVALID_INPUT' || code === 'BAD_REQUEST') status = 400;
    else if (code === 'CONFLICT') status = 409;
  }

  const rawMsg = err instanceof Error ? err.message : String(err);
  const sanitized = redactSecrets(rawMsg).slice(0, 400);
  return c.json({ error: sanitized, code }, status);
}

/**
 * Registers loopback-only, page-key-guarded WP-6 headless host pairing, revocation, status,
 * operation dispatch, artifact pull, disconnect/reconnect reconciliation, and Stop routes.
 * Strictly gated OFF (`404 HEADLESS_HOST_OFF`) while `LATTICE_NATIVE_HEADLESS_HOST` is OFF (default).
 */
export function registerHeadlessHostRoutes(api: Hono, deps: HeadlessHostRoutesDeps): void {
  api.get('/headless-hosts/status', (c) => {
    try {
      assertLoopbackListener(c);
      const coord = requireCoordinator(deps);
      return c.json(coord.getStatus());
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });

  api.get('/headless-hosts', (c) => {
    try {
      assertLoopbackListener(c);
      const coord = requireCoordinator(deps);
      return c.json({
        enabled: true,
        hosts: coord.listHostsWithState(),
        remoteInfraDeployed: false as const,
      });
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });

  api.post('/headless-hosts/pair', async (c) => {
    try {
      assertLoopbackListener(c);
      deps.requireApproval(c);
      const coord = requireCoordinator(deps);
      const body = await parseJsonBody(c, pairBodySchema);
      const result = await coord.pairLoopbackHost(body);
      return c.json(result, 201);
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });

  api.post('/headless-hosts/:hostId/revoke', async (c) => {
    try {
      assertLoopbackListener(c);
      deps.requireApproval(c);
      const coord = requireCoordinator(deps);
      const body = await parseJsonBody(c, revokeBodySchema);
      const result = await coord.revokeHost(c.req.param('hostId'), body.reason);
      return c.json(result);
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });

  api.post('/headless-hosts/:hostId/bump-epoch', async (c) => {
    try {
      assertLoopbackListener(c);
      deps.requireApproval(c);
      const coord = requireCoordinator(deps);
      const result = await coord.bumpFencingEpoch(c.req.param('hostId'));
      return c.json(result);
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });

  api.post('/headless-hosts/:hostId/disconnect', async (c) => {
    try {
      assertLoopbackListener(c);
      deps.requireApproval(c);
      const coord = requireCoordinator(deps);
      const body = await parseOptionalJsonBody(c, disconnectBodySchema);
      const result = coord.disconnectHost(c.req.param('hostId'), body.reason);
      return c.json(result);
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });

  api.post('/headless-hosts/:hostId/reconnect', async (c) => {
    try {
      assertLoopbackListener(c);
      deps.requireApproval(c);
      const coord = requireCoordinator(deps);
      const body = await parseOptionalJsonBody(c, reconnectBodySchema);
      const result = await coord.reconnectHost(c.req.param('hostId'), body);
      return c.json(result);
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });

  api.post('/headless-hosts/:hostId/operations', async (c) => {
    try {
      assertLoopbackListener(c);
      deps.requireApproval(c);
      const coord = requireCoordinator(deps);
      const body = await parseJsonBody(c, submitOpBodySchema);
      const operation = await coord.submitOperation({
        ...body,
        hostId: c.req.param('hostId'),
      });
      return c.json({ operation }, 201);
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });

  api.get('/headless-hosts/operations/:operationId', async (c) => {
    try {
      assertLoopbackListener(c);
      const coord = requireCoordinator(deps);
      if (c.req.query('endpoint') !== undefined || c.req.header('x-lattice-host-endpoint') !== undefined) {
        throw coded(
          'Per-request endpoint overrides are forbidden; rebind the host via POST /headless-hosts/:hostId/reconnect.',
          'INVALID_INPUT',
        );
      }
      const opId = c.req.param('operationId');
      const operation = c.req.query('sync') === '1'
        ? await coord.syncOperation(opId)
        : coord.executionHost.getOperation(opId);
      if (!operation) {
        throw coded(`The app can’t find the requested host operation (${opId}).`, 'NOT_FOUND');
      }
      return c.json({ operation });
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });

  api.post('/headless-hosts/operations/:operationId/pull-artifacts', async (c) => {
    try {
      assertLoopbackListener(c);
      deps.requireApproval(c);
      const coord = requireCoordinator(deps);
      const artifacts = await coord.pullOperationArtifacts(c.req.param('operationId'));
      return c.json({ artifacts });
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });

  api.post('/headless-hosts/operations/:operationId/stop', async (c) => {
    try {
      assertLoopbackListener(c);
      deps.requireApproval(c);
      const coord = requireCoordinator(deps);
      if (c.req.query('endpoint') !== undefined || c.req.header('x-lattice-host-endpoint') !== undefined) {
        throw coded(
          'Per-request endpoint overrides are forbidden; rebind the host via POST /headless-hosts/:hostId/reconnect.',
          'INVALID_INPUT',
        );
      }
      const body = await parseOptionalJsonBody(c, stopBodySchema);
      const result = await coord.stopOperation(
        c.req.param('operationId'),
        body.reason,
      );
      return c.json(result);
    } catch (err) {
      return respondHeadlessHostError(c, err);
    }
  });
}
