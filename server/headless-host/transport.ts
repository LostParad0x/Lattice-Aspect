import http from 'node:http';
import type {
  HeadlessHostArtifactTransferSpec,
  HeadlessHostCapabilities,
  HeadlessHostTransport,
} from '../../shared/native-architecture-contracts.js';
import type { AllowedBackend } from '../../shared/runtime-contract-v2.js';
import type { MountForwardingSpec } from './allowlist.js';
import type { VerifiedTaskProcessIdentity } from './process-custody.js';
import type {
  HeadlessOperationJournalEvent,
  HeadlessOperationState,
  RemoteOperationQueryResult,
} from './runner.js';

export type HeadlessHostTransportErrorCode =
  | 'NON_LOOPBACK_FORBIDDEN'
  | 'INVALID_ENDPOINT'
  | 'TRANSPORT_UNREACHABLE'
  | 'TRANSPORT_TIMEOUT'
  | 'REMOTE_HTTP_ERROR'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_RESPONSE';

export const HEADLESS_HOST_RECOVERY_TOKEN_HEADER = 'x-lattice-recovery-token' as const;

export class HeadlessHostTransportError extends Error {
  readonly code: HeadlessHostTransportErrorCode;
  readonly statusCode?: number;
  readonly remoteCode?: string;
  readonly remoteBody?: Record<string, unknown>;

  constructor(
    code: HeadlessHostTransportErrorCode,
    message: string,
    opts?: { readonly statusCode?: number; readonly remoteCode?: string; readonly remoteBody?: Record<string, unknown>; readonly cause?: unknown },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'HeadlessHostTransportError';
    this.code = code;
    if (opts?.statusCode !== undefined) this.statusCode = opts.statusCode;
    if (opts?.remoteCode !== undefined) this.remoteCode = opts.remoteCode;
    if (opts?.remoteBody !== undefined) this.remoteBody = opts.remoteBody;
  }
}

export interface RemoteHostHealthResponse {
  readonly ok: boolean;
  readonly protocolVersion: 1;
  readonly paired: boolean;
  readonly revoked: boolean;
  readonly closing?: boolean;
  readonly platform: 'win32' | 'darwin' | 'linux';
  readonly hostId?: string;
  readonly bootId?: string;
  readonly hostInstanceId?: string;
  readonly fencingEpoch?: number;
  readonly durableReceiptKnown?: boolean;
  readonly processIdentity?: VerifiedTaskProcessIdentity;
}

export interface RemoteIdentityChallengeRequest {
  readonly hostId: string;
  readonly nonce: string;
}

export interface RemoteIdentityChallengeResponse {
  readonly hostId: string;
  readonly hostInstanceId: string;
  readonly bootId: string;
  readonly fencingEpoch: number;
  readonly publicKeyPem: string;
  readonly signatureBase64: string;
}

export interface RemotePairChallengeRequest {
  readonly pairingKey: string;
  readonly hostId: string;
  readonly challengeId: string;
  readonly challengePayload: string;
}

export interface RemotePairChallengeResponse {
  readonly publicKeyPem: string;
  readonly signatureBase64: string;
  readonly capabilities: HeadlessHostCapabilities;
  readonly bootId?: string;
  readonly hostInstanceId?: string;
  readonly durableReceiptKnown?: boolean;
}

export interface RemotePairActivateRequest {
  readonly pairingKey: string;
  readonly hostId: string;
  readonly sessionToken: string;
  readonly fencingEpoch: number;
  readonly allowedRoots: readonly string[];
  readonly tokenExpiresAt?: string;
  /** Narrowly scoped recovery proof token limited strictly to GET /v1/operations/:id and POST /v1/operations/:id/stop. */
  readonly recoveryToken?: string;
}

export interface RemotePairActivateResponse {
  readonly activated: true;
  readonly bootId?: string;
  readonly hostInstanceId?: string;
  readonly durableReceiptKnown?: boolean;
}

export interface RemoteRotateEpochRequest {
  readonly newSessionToken: string;
  readonly newFencingEpoch: number;
  readonly newTokenExpiresAt?: string;
}

export interface RemoteSubmitOperationPayload {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly hostId: string;
  readonly fencingEpoch: number;
  readonly provider: AllowedBackend | string;
  readonly worktreePath: string;
  readonly cwd?: string;
  readonly mutating?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly mounts?: readonly (string | MountForwardingSpec)[];
  readonly payload?: unknown;
}

export interface RemoteSubmitOperationResponse {
  readonly operationId: string;
  readonly hostId?: string;
  readonly state: HeadlessOperationState;
  readonly lastSeq: number;
  readonly events: readonly HeadlessOperationJournalEvent[];
  readonly processIdentity?: VerifiedTaskProcessIdentity;
  readonly bootId?: string;
  readonly hostInstanceId?: string;
  readonly fencingEpoch?: number;
}

export interface RemoteQueryOperationResponse extends RemoteOperationQueryResult {
  readonly artifacts?: readonly HeadlessHostArtifactTransferSpec[];
  readonly processIdentity?: VerifiedTaskProcessIdentity;
  readonly bootId?: string;
  readonly hostInstanceId?: string;
  readonly fencingEpoch?: number;
  readonly durableReceiptKnown?: boolean;
}

export interface RemotePullArtifactResponse {
  readonly spec: HeadlessHostArtifactTransferSpec;
  readonly contentBase64: string;
}

export interface RemoteStopOperationResponse {
  readonly operationId?: string;
  readonly hostId?: string;
  readonly hostInstanceId?: string;
  readonly bootId?: string;
  readonly fencingEpoch?: number;
  readonly status?: 'stopped' | 'termination_uncertain' | HeadlessOperationState;
  readonly stopped: boolean;
  readonly verified?: boolean;
  readonly identityVerified: boolean;
  readonly reason: string;
  readonly state: HeadlessOperationState;
  readonly events: readonly HeadlessOperationJournalEvent[];
  readonly processIdentity?: VerifiedTaskProcessIdentity;
}

export interface RemoteOperationTerminationEvidence {
  readonly operationId: string;
  readonly terminationStatus: 'confirmed_stopped' | 'termination_uncertain';
  readonly verified: boolean;
  readonly reason?: string;
  readonly processIdentity?: VerifiedTaskProcessIdentity;
}

export interface RemoteRevokeHostResponse {
  readonly revoked: true;
  readonly credentialsRevoked?: boolean;
  readonly operations?: readonly RemoteOperationTerminationEvidence[];
  readonly allTerminated?: boolean;
}

/**
 * Clean transport abstraction for WP-6 headless execution hosts.
 * Supports strictly `127.0.0.1` loopback HTTP stand-in transport and R13 SSH loopback port-forwarding
 * transport (`ssh_tunnel`), keeping pairing, fencing, allowlist, and artifact verification transport-agnostic.
 */
export interface HeadlessHostTransportClient {
  readonly transportKind: HeadlessHostTransport;
  health(endpoint: string): Promise<RemoteHostHealthResponse>;
  capabilities(endpoint: string): Promise<HeadlessHostCapabilities>;
  requestIdentityChallenge?(endpoint: string, req: RemoteIdentityChallengeRequest): Promise<RemoteIdentityChallengeResponse>;
  requestPairingChallenge(endpoint: string, req: RemotePairChallengeRequest): Promise<RemotePairChallengeResponse>;
  activatePairing(endpoint: string, req: RemotePairActivateRequest): Promise<RemotePairActivateResponse>;
  rotateEpoch(endpoint: string, sessionToken: string, req: RemoteRotateEpochRequest): Promise<{ readonly fencingEpoch: number }>;
  submitOperation(endpoint: string, sessionToken: string, req: RemoteSubmitOperationPayload): Promise<RemoteSubmitOperationResponse>;
  queryOperation(endpoint: string, sessionToken: string, operationId: string, afterSeq: number): Promise<RemoteQueryOperationResponse>;
  pullArtifact(endpoint: string, sessionToken: string, operationId: string, artifactId: string): Promise<RemotePullArtifactResponse>;
  stopOperation(endpoint: string, sessionToken: string, operationId: string, reason?: string): Promise<RemoteStopOperationResponse>;
  revokeHost(endpoint: string, sessionToken: string, reason: string): Promise<RemoteRevokeHostResponse>;
  queryOperationWithRecovery?(endpoint: string, recoveryToken: string, operationId: string, afterSeq: number): Promise<RemoteQueryOperationResponse>;
  stopOperationWithRecovery?(endpoint: string, recoveryToken: string, operationId: string, reason?: string): Promise<RemoteStopOperationResponse>;
}

const LOOPBACK_BIND_HOST = '127.0.0.1';
const LOOPBACK_CLIENT_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 24 * 1024 * 1024;

/**
 * Enforces Amendment 5 / Rule 6 bind boundary: standalone headless host prep binds ONLY to `127.0.0.1`.
 */
export function assertLoopbackBindHost(host: string): '127.0.0.1' {
  const normalized = typeof host === 'string' ? host.trim().toLowerCase() : '';
  if (normalized !== LOOPBACK_BIND_HOST) {
    throw new HeadlessHostTransportError(
      'NON_LOOPBACK_FORBIDDEN',
      `Refusing non-loopback bind host "${String(host)}": Stage 8 preparation binds strictly to 127.0.0.1 only.`,
    );
  }
  return LOOPBACK_BIND_HOST;
}

/**
 * Enforces Amendment 5 / Rule 6 client endpoint boundary: strictly `http://127.0.0.1:<port>`
 * (or `localhost` / `[::1]`), never non-loopback, never credentials in URL, never external schemes.
 */
export function assertLoopbackEndpointUrl(endpoint: string): URL {
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', 'Headless host endpoint must be a non-empty loopback HTTP URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint.trim());
  } catch (err) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', `Invalid headless host endpoint URL: ${endpoint}`, { cause: err });
  }
  if (parsed.protocol !== 'http:') {
    throw new HeadlessHostTransportError(
      'NON_LOOPBACK_FORBIDDEN',
      `Refusing non-HTTP scheme "${parsed.protocol}" in loopback fixture transport; only http://127.0.0.1:<port> is permitted.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', 'Headless host endpoint must not embed credentials.');
  }
  if (!LOOPBACK_CLIENT_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new HeadlessHostTransportError(
      'NON_LOOPBACK_FORBIDDEN',
      `Refusing non-loopback headless host address "${parsed.hostname}": only loopback (127.0.0.1) is allowed until Rule 6 transport approval.`,
    );
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HeadlessHostTransportError('INVALID_ENDPOINT', `Headless host loopback endpoint must include an explicit port (1..65535): ${endpoint}`);
  }
  return parsed;
}

export interface LoopbackHttpHostTransportOptions {
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

/**
 * Strictly loopback-only (`127.0.0.1`) HTTP implementation of `HeadlessHostTransportClient`
 * for Stage 8 stand-in and child-process testing. Never opens external sockets or follows redirects.
 */
export class LoopbackHttpHostTransport implements HeadlessHostTransportClient {
  readonly transportKind: HeadlessHostTransport = 'stdio_loopback';
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(options: LoopbackHttpHostTransportOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  private requestJson<T>(
    endpoint: string,
    method: 'GET' | 'POST',
    pathname: string,
    opts: { readonly bearerToken?: string; readonly recoveryToken?: string; readonly body?: unknown } = {},
  ): Promise<T> {
    const base = assertLoopbackEndpointUrl(endpoint);
    const bodyText = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    if (opts.bearerToken) {
      headers.authorization = `Bearer ${opts.bearerToken}`;
    }
    if (opts.recoveryToken) {
      headers[HEADLESS_HOST_RECOVERY_TOKEN_HEADER] = opts.recoveryToken;
    }
    if (bodyText !== undefined) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = String(Buffer.byteLength(bodyText, 'utf8'));
    }

    return new Promise<T>((resolve, reject) => {
      const req = http.request(
        {
          hostname: base.hostname === 'localhost' ? '127.0.0.1' : base.hostname.replace(/^\[|\]$/g, ''),
          port: Number(base.port),
          path: pathname,
          method,
          headers,
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > this.maxResponseBytes) {
              res.destroy();
              reject(new HeadlessHostTransportError('RESPONSE_TOO_LARGE', `Loopback host response exceeded ${this.maxResponseBytes} bytes.`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const rawText = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            let parsed: unknown = undefined;
            if (rawText.trim()) {
              try {
                parsed = JSON.parse(rawText);
              } catch (err) {
                reject(new HeadlessHostTransportError('INVALID_RESPONSE', `Invalid JSON response from loopback host (status ${status}).`, { statusCode: status, cause: err }));
                return;
              }
            }
            if (status < 200 || status >= 300) {
              const rec = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
              const message = typeof rec?.error === 'string' ? rec.error : `Loopback host returned HTTP ${status}`;
              const remoteCode = typeof rec?.code === 'string' ? rec.code : undefined;
              reject(new HeadlessHostTransportError('REMOTE_HTTP_ERROR', message, { statusCode: status, remoteCode, remoteBody: rec }));
              return;
            }
            resolve(parsed as T);
          });
        },
      );

      req.on('timeout', () => {
        req.destroy();
        reject(new HeadlessHostTransportError('TRANSPORT_TIMEOUT', `Loopback host request timed out after ${this.timeoutMs} ms.`));
      });
      req.on('error', (err) => {
        reject(new HeadlessHostTransportError('TRANSPORT_UNREACHABLE', `Loopback host unreachable: ${err.message}`, { cause: err }));
      });

      if (bodyText !== undefined) {
        req.write(bodyText, 'utf8');
      }
      req.end();
    });
  }

  health(endpoint: string): Promise<RemoteHostHealthResponse> {
    return this.requestJson<RemoteHostHealthResponse>(endpoint, 'GET', '/v1/health');
  }

  capabilities(endpoint: string): Promise<HeadlessHostCapabilities> {
    return this.requestJson<HeadlessHostCapabilities>(endpoint, 'GET', '/v1/capabilities');
  }

  requestIdentityChallenge(endpoint: string, req: RemoteIdentityChallengeRequest): Promise<RemoteIdentityChallengeResponse> {
    return this.requestJson<RemoteIdentityChallengeResponse>(endpoint, 'POST', '/v1/identity/challenge', { body: req });
  }

  requestPairingChallenge(endpoint: string, req: RemotePairChallengeRequest): Promise<RemotePairChallengeResponse> {
    return this.requestJson<RemotePairChallengeResponse>(endpoint, 'POST', '/v1/pair/challenge', { body: req });
  }

  activatePairing(endpoint: string, req: RemotePairActivateRequest): Promise<RemotePairActivateResponse> {
    return this.requestJson<RemotePairActivateResponse>(endpoint, 'POST', '/v1/pair/activate', { body: req });
  }

  rotateEpoch(endpoint: string, sessionToken: string, req: RemoteRotateEpochRequest): Promise<{ readonly fencingEpoch: number }> {
    return this.requestJson<{ readonly fencingEpoch: number }>(endpoint, 'POST', '/v1/session/rotate', {
      bearerToken: sessionToken,
      body: req,
    });
  }

  submitOperation(endpoint: string, sessionToken: string, req: RemoteSubmitOperationPayload): Promise<RemoteSubmitOperationResponse> {
    return this.requestJson<RemoteSubmitOperationResponse>(endpoint, 'POST', '/v1/operations', {
      bearerToken: sessionToken,
      body: req,
    });
  }

  queryOperation(endpoint: string, sessionToken: string, operationId: string, afterSeq: number): Promise<RemoteQueryOperationResponse> {
    const encodedId = encodeURIComponent(operationId);
    return this.requestJson<RemoteQueryOperationResponse>(
      endpoint,
      'GET',
      `/v1/operations/${encodedId}?afterSeq=${Math.max(0, Math.floor(afterSeq))}`,
      { bearerToken: sessionToken },
    );
  }

  queryOperationWithRecovery(endpoint: string, recoveryToken: string, operationId: string, afterSeq: number): Promise<RemoteQueryOperationResponse> {
    const encodedId = encodeURIComponent(operationId);
    return this.requestJson<RemoteQueryOperationResponse>(
      endpoint,
      'GET',
      `/v1/operations/${encodedId}?afterSeq=${Math.max(0, Math.floor(afterSeq))}`,
      { recoveryToken },
    );
  }

  pullArtifact(endpoint: string, sessionToken: string, operationId: string, artifactId: string): Promise<RemotePullArtifactResponse> {
    const encodedOp = encodeURIComponent(operationId);
    const encodedArt = encodeURIComponent(artifactId);
    return this.requestJson<RemotePullArtifactResponse>(
      endpoint,
      'GET',
      `/v1/operations/${encodedOp}/artifacts/${encodedArt}`,
      { bearerToken: sessionToken },
    );
  }

  stopOperation(endpoint: string, sessionToken: string, operationId: string, reason?: string): Promise<RemoteStopOperationResponse> {
    const encodedOp = encodeURIComponent(operationId);
    return this.requestJson<RemoteStopOperationResponse>(
      endpoint,
      'POST',
      `/v1/operations/${encodedOp}/stop`,
      { bearerToken: sessionToken, body: reason ? { reason } : {} },
    );
  }

  stopOperationWithRecovery(endpoint: string, recoveryToken: string, operationId: string, reason?: string): Promise<RemoteStopOperationResponse> {
    const encodedOp = encodeURIComponent(operationId);
    return this.requestJson<RemoteStopOperationResponse>(
      endpoint,
      'POST',
      `/v1/operations/${encodedOp}/stop`,
      { recoveryToken, body: reason ? { reason } : {} },
    );
  }

  revokeHost(endpoint: string, sessionToken: string, reason: string): Promise<RemoteRevokeHostResponse> {
    return this.requestJson<RemoteRevokeHostResponse>(endpoint, 'POST', '/v1/revoke', {
      bearerToken: sessionToken,
      body: { reason },
    });
  }
}
