import crypto from 'node:crypto';
import type {
  HeadlessHostArtifactTransferSpec,
  HeadlessHostCapabilities,
  HeadlessHostPairingRecord,
  HeadlessHostStatusSummary,
  HeadlessHostTransport,
} from '../../shared/native-architecture-contracts.js';
import type { AllowedBackend } from '../../shared/runtime-contract-v2.js';
import type { SecretProtector } from '../lib/dpapi.js';
import { SecretStore } from '../lib/secret-store.js';
import type { HeadlessRemotePlatform, MountForwardingSpec } from './allowlist.js';
import {
  HeadlessHostRegistryError,
  type HeadlessHostRegistry,
} from './pairing.js';
import type { VerifiedTaskProcessIdentity } from './process-custody.js';
import {
  HeadlessExecutionHostError,
  type HeadlessExecutionHost,
  type HeadlessOperationRecord,
  type HeadlessOperationState,
  type HostReconnectReconciliationResult,
  type MarkUnreachableResult,
  type OperationRevocationEvidence,
  type RemoteOperationQueryResult,
  type StoredHeadlessArtifact,
} from './runner.js';
import {
  SshLoopbackHttpHostTransport,
  SshLoopbackTunnelManager,
  type SshLoopbackTunnel,
  type SshLoopbackTunnelConfig,
  type SshLoopbackTunnelOptions,
  type SshTunnelStopResult,
} from './ssh-transport.js';
import {
  assertLoopbackEndpointUrl,
  HeadlessHostTransportError,
  LoopbackHttpHostTransport,
  type HeadlessHostTransportClient,
  type RemoteIdentityChallengeResponse,
  type RemoteStopOperationResponse,
} from './transport.js';

export const HEADLESS_HOST_RECOVERY_VAULT_FILE = 'headless-host/recovery-vault.json' as const;
export const HEADLESS_HOST_RECOVERY_VAULT_ENTROPY = 'agentic-os-headless-host-recovery-v1' as const;

export interface PersistedRecoveryVaultEntry {
  readonly endpoint: string;
  readonly recoveryToken: string;
  readonly hostInstanceId?: string;
  readonly bootId?: string;
  readonly updatedAt: string;
}

export interface ReconnectHostOptions {
  readonly endpoint?: string;
  readonly pairingKey?: string;
  readonly tokenTtlSeconds?: number;
}

export interface CoordinatorReconnectHostResult extends HostReconnectReconciliationResult {
  readonly mode: 'active_session' | 'recovery_only' | 'session_reattached';
  readonly executionRestored: boolean;
  readonly fencingEpoch?: number;
}

export type HeadlessHostConnectivity = 'online' | 'disconnected' | 'unreachable' | 'degraded' | 'revoked' | 'unknown';

export interface HeadlessHostStateEntry extends HeadlessHostPairingRecord {
  readonly connectivity: HeadlessHostConnectivity;
  readonly hasActiveSession: boolean;
}

export interface PairLoopbackHostInput {
  readonly hostId?: string;
  readonly label: string;
  readonly endpoint: string;
  readonly pairingKey: string;
  readonly allowedRoots: readonly string[];
  readonly remotePlatform?: HeadlessRemotePlatform;
  readonly transport?: HeadlessHostTransport;
  readonly tokenTtlSeconds?: number;
}

export interface PairLoopbackHostResult {
  readonly host: HeadlessHostPairingRecord;
  readonly capabilities: HeadlessHostCapabilities;
}

export interface AttachHostSessionInput {
  readonly endpoint: string;
  readonly sessionToken?: string;
  readonly recoveryToken?: string;
  readonly bootId?: string;
  readonly hostInstanceId?: string;
}

export interface RevokeHostResult {
  readonly host: HeadlessHostPairingRecord;
  readonly remoteNotified: boolean;
  readonly credentialsRevoked: boolean;
  readonly operations: readonly OperationRevocationEvidence[];
  readonly allTerminated: boolean;
}

export interface SubmitRemoteOperationInput {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly hostId: string;
  readonly provider: AllowedBackend | string;
  readonly worktreePath: string;
  readonly cwd?: string;
  readonly fencingEpoch?: number;
  readonly mutating?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly mounts?: readonly (string | MountForwardingSpec)[];
  readonly payload?: unknown;
}

export interface StopRemoteOperationResult {
  readonly operationId: string;
  readonly status: 'stopped' | 'termination_uncertain' | HeadlessOperationState;
  readonly stopped: boolean;
  readonly verified: boolean;
  readonly identityVerified: boolean;
  readonly reason: string;
  readonly operation: HeadlessOperationRecord;
}

export interface HeadlessHostCoordinatorStatus {
  readonly summary: HeadlessHostStatusSummary;
  readonly hosts: readonly HeadlessHostStateEntry[];
  readonly operations: readonly HeadlessOperationRecord[];
}

export interface HeadlessHostCoordinatorShutdownResult {
  readonly closedTunnels: number;
  readonly allTunnelsStopped: boolean;
  readonly clearedSessions: number;
}

export interface HeadlessHostCoordinatorOptions {
  readonly registry: HeadlessHostRegistry;
  readonly executionHost: HeadlessExecutionHost;
  readonly transport?: HeadlessHostTransportClient;
  readonly sshTunnelManager?: SshLoopbackTunnelManager;
  readonly defaultTokenTtlSeconds?: number;
  /** Optional data directory for OS-protected `SecretStore` recovery vault (`<dataDir>/headless-host/recovery-vault.json`). Defaults to `registry.db.dataDir`. */
  readonly dataDir?: string;
  /** Optional pre-configured `SecretStore` holding ONLY scoped recovery proofs (never execution session tokens). */
  readonly recoverySecretStore?: SecretStore;
  /** Optional injectable `SecretProtector` for tests (default uses Windows DPAPI via `SecretStore`). */
  readonly recoverySecretProtector?: SecretProtector;
}

interface ActiveHostSession {
  readonly endpoint: string;
  sessionToken: string;
  bootId?: string;
  hostInstanceId?: string;
}

interface RecoveryHostSession {
  readonly endpoint: string;
  readonly recoveryToken: string;
  readonly hostInstanceId?: string;
  readonly bootId?: string;
}

const DEFAULT_TOKEN_TTL_SECONDS = 3600;
const RETRYABLE_AUTH_REMOTE_CODES = new Set([
  'TOKEN_EXPIRED',
  'TOKEN_INVALID',
  'TOKEN_REVOKED',
  'HOST_REVOKED',
  'HOST_NOT_PAIRED',
]);

function normalizeOptionalLoopbackEndpoint(endpoint?: string): string | undefined {
  if (endpoint === undefined) return undefined;
  const trimmed = endpoint.trim();
  if (!trimmed) return undefined;
  const parsed = assertLoopbackEndpointUrl(trimmed);
  return `${parsed.protocol}//${parsed.host}`;
}

function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseEd25519PublicKey(publicKeyPem: string, errorCode: 'SIGNATURE_INVALID' | 'HOST_IDENTITY_MISMATCH'): {
  readonly key: crypto.KeyObject;
  readonly fingerprint: string;
} {
  if (typeof publicKeyPem !== 'string' || !publicKeyPem.trim()) {
    throw new HeadlessHostRegistryError(errorCode, 'Missing Ed25519 public key PEM.');
  }
  let publicKey: crypto.KeyObject;
  try {
    publicKey = crypto.createPublicKey(publicKeyPem);
  } catch (err) {
    throw new HeadlessHostRegistryError(errorCode, 'Invalid Ed25519 public key PEM.', err);
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    throw new HeadlessHostRegistryError(
      errorCode,
      `Headless host identity requires an Ed25519 public key; received ${String(publicKey.asymmetricKeyType)}.`,
    );
  }
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = sha256Hex(Buffer.isBuffer(spkiDer) ? spkiDer : Buffer.from(spkiDer));
  return { key: publicKey, fingerprint };
}

function verifyEd25519ChallengeSignature(
  publicKeyPem: string,
  signatureBase64: string,
  challengePayload: string,
  errorCode: 'SIGNATURE_INVALID' | 'HOST_IDENTITY_MISMATCH' = 'SIGNATURE_INVALID',
): { readonly fingerprint: string } {
  const { key: publicKey, fingerprint } = parseEd25519PublicKey(publicKeyPem, errorCode);
  if (typeof signatureBase64 !== 'string' || !signatureBase64.trim()) {
    throw new HeadlessHostRegistryError(errorCode, 'Missing Ed25519 challenge signature.');
  }
  let verified = false;
  try {
    verified = crypto.verify(null, Buffer.from(challengePayload, 'utf8'), publicKey, Buffer.from(signatureBase64, 'base64'));
  } catch (err) {
    throw new HeadlessHostRegistryError(errorCode, 'Ed25519 challenge signature verification failed.', err);
  }
  if (!verified) {
    throw new HeadlessHostRegistryError(errorCode, 'Ed25519 challenge signature did not verify against Ed25519 public key.');
  }
  return { fingerprint };
}

function extractRemoteProcessIdentity(body: Record<string, unknown> | undefined): VerifiedTaskProcessIdentity | undefined {
  const raw = body?.processIdentity;
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.pid !== 'number' || typeof rec.creationTime !== 'string' || typeof rec.verified !== 'boolean') {
    return undefined;
  }
  return {
    pid: rec.pid,
    creationTime: rec.creationTime,
    ...(typeof rec.executable === 'string' ? { executable: rec.executable } : {}),
    verified: rec.verified,
  };
}

/**
 * Coordinates paired loopback / R13 SSH-forwarded `lattice-host` sessions.
 * Active execution Bearer session tokens stay strictly in memory (never persisted in SQLite or SecretStore
 * and never emitted by status/list/pair APIs). Narrowly scoped recovery proofs (`endpoint`, `recoveryToken`,
 * `hostInstanceId`, `bootId`) are persisted in Agentic OS's OS-protected `SecretStore`
 * (`<dataDir>/headless-host/recovery-vault.json`) so verified status/Stop/reconciliation survive restarts,
 * expiry, and revocation without ever restoring execution authority.
 */
export class HeadlessHostCoordinator {
  readonly registry: HeadlessHostRegistry;
  readonly executionHost: HeadlessExecutionHost;
  private readonly transport: HeadlessHostTransportClient;
  readonly sshTunnelManager: SshLoopbackTunnelManager;
  private readonly defaultTokenTtlSeconds: number;
  private readonly recoverySecretStore: SecretStore | undefined;
  private readonly explicitRecoveryStore: boolean;
  private recoveryVaultWriteChain: Promise<void> = Promise.resolve();
  private readonly sessions = new Map<string, ActiveHostSession>();
  private readonly recoverySessions = new Map<string, RecoveryHostSession>();
  private readonly remoteArtifactsByOp = new Map<string, readonly HeadlessHostArtifactTransferSpec[]>();

  constructor(options: HeadlessHostCoordinatorOptions) {
    this.registry = options.registry;
    this.executionHost = options.executionHost;
    this.transport = options.transport ?? new LoopbackHttpHostTransport();
    this.sshTunnelManager = options.sshTunnelManager
      ?? (this.transport instanceof SshLoopbackHttpHostTransport
        ? this.transport.tunnelManager
        : new SshLoopbackTunnelManager());
    this.defaultTokenTtlSeconds = options.defaultTokenTtlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
    const resolvedDataDir = options.dataDir ?? options.registry.db.dataDir;
    this.explicitRecoveryStore = Boolean(options.recoverySecretStore || options.recoverySecretProtector);
    this.recoverySecretStore = options.recoverySecretStore ?? (
      resolvedDataDir
        ? new SecretStore(resolvedDataDir, {
          file: HEADLESS_HOST_RECOVERY_VAULT_FILE,
          entropy: HEADLESS_HOST_RECOVERY_VAULT_ENTROPY,
          label: 'Headless host recovery vault',
          ...(options.recoverySecretProtector ? { protector: options.recoverySecretProtector } : {}),
        })
        : undefined
    );
  }

  private getValidActiveSession(hostId: string, requiredScope?: string): ActiveHostSession | undefined {
    try {
      return this.getSessionOrThrow(hostId, requiredScope);
    } catch {
      return undefined;
    }
  }

  private async loadRecoveryVaultMap(options: { readonly forceReverify?: boolean } = {}): Promise<Record<string, PersistedRecoveryVaultEntry>> {
    if (!this.recoverySecretStore) return {};
    if (options.forceReverify) {
      let diskState: ReturnType<SecretStore['state']>;
      try {
        diskState = await this.recoverySecretStore.check();
      } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
        if (!this.explicitRecoveryStore && code === 'UNSUPPORTED') {
          return {};
        }
        throw new HeadlessHostRegistryError(
          'RECOVERY_VAULT_UNAVAILABLE',
          'Headless host recovery vault could not be verified on disk; refusing to proceed.',
          err,
        );
      }
      if (diskState === 'none') return {};
      if (diskState !== 'saved') {
        throw new HeadlessHostRegistryError(
          'RECOVERY_VAULT_UNAVAILABLE',
          `Headless host recovery vault is ${diskState}; refusing to overwrite existing entries.`,
        );
      }
    }

    let raw: string | undefined;
    try {
      raw = await this.recoverySecretStore.get();
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
      if (!this.explicitRecoveryStore && code === 'UNSUPPORTED') {
        return {};
      }
      throw new HeadlessHostRegistryError(
        'RECOVERY_VAULT_UNAVAILABLE',
        'Headless host recovery vault could not be read or decrypted.',
        err,
      );
    }
    if (raw === undefined) {
      // Distinguish genuinely missing vault file ('none') from an unreadable store.
      if (this.recoverySecretStore.state() !== 'none') {
        throw new HeadlessHostRegistryError(
          'RECOVERY_VAULT_UNAVAILABLE',
          'Headless host recovery vault file exists but returned empty data; refusing to treat as empty.',
        );
      }
      return {};
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new HeadlessHostRegistryError(
        'RECOVERY_VAULT_UNAVAILABLE',
        'Headless host recovery vault JSON is corrupt or unreadable; refusing to overwrite existing entries.',
        err,
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HeadlessHostRegistryError(
        'RECOVERY_VAULT_UNAVAILABLE',
        'Headless host recovery vault payload has an invalid root shape; refusing to overwrite existing entries.',
      );
    }

    const out: Record<string, PersistedRecoveryVaultEntry> = {};
    for (const [hostId, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      if (typeof rec.endpoint !== 'string' || typeof rec.recoveryToken !== 'string' || !rec.recoveryToken.trim()) {
        continue;
      }
      let canonicalEndpoint: string;
      try {
        const parsedUrl = assertLoopbackEndpointUrl(rec.endpoint);
        canonicalEndpoint = `${parsedUrl.protocol}//${parsedUrl.host}`;
      } catch {
        continue;
      }
      out[hostId] = {
        endpoint: canonicalEndpoint,
        recoveryToken: rec.recoveryToken.trim(),
        ...(typeof rec.hostInstanceId === 'string' && rec.hostInstanceId.trim() ? { hostInstanceId: rec.hostInstanceId.trim() } : {}),
        ...(typeof rec.bootId === 'string' && rec.bootId.trim() ? { bootId: rec.bootId.trim() } : {}),
        updatedAt: typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? rec.updatedAt.trim() : new Date().toISOString(),
      };
    }
    return out;
  }

  private async persistRecoveryVaultEntry(hostId: string, entry: PersistedRecoveryVaultEntry): Promise<void> {
    const sanitized: PersistedRecoveryVaultEntry = {
      endpoint: entry.endpoint,
      recoveryToken: entry.recoveryToken,
      ...(entry.hostInstanceId ? { hostInstanceId: entry.hostInstanceId } : {}),
      ...(entry.bootId ? { bootId: entry.bootId } : {}),
      updatedAt: entry.updatedAt,
    };

    if (!this.recoverySecretStore) {
      this.recoverySessions.set(hostId, {
        endpoint: sanitized.endpoint,
        recoveryToken: sanitized.recoveryToken,
        ...(sanitized.hostInstanceId ? { hostInstanceId: sanitized.hostInstanceId } : {}),
        ...(sanitized.bootId ? { bootId: sanitized.bootId } : {}),
      });
      return;
    }

    const writeTask = this.recoveryVaultWriteChain.then(async () => {
      // C3R-1: Distinguish missing file ('none' -> {}) from read/decrypt/parse failure -> FAIL CLOSED!
      // NEVER treat a failed read as {} and wipe other hosts' valid recovery entries.
      const existing = await this.loadRecoveryVaultMap({ forceReverify: true });
      const next: Record<string, PersistedRecoveryVaultEntry> = {
        ...existing,
        [hostId]: sanitized,
      };
      await this.recoverySecretStore!.save(JSON.stringify(next));
    });
    this.recoveryVaultWriteChain = writeTask.catch(() => undefined);
    try {
      await writeTask;
    } catch (err) {
      if (err instanceof HeadlessHostRegistryError) {
        throw err;
      }
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
      if (!this.explicitRecoveryStore && code === 'UNSUPPORTED') {
        this.recoverySessions.set(hostId, {
          endpoint: sanitized.endpoint,
          recoveryToken: sanitized.recoveryToken,
          ...(sanitized.hostInstanceId ? { hostInstanceId: sanitized.hostInstanceId } : {}),
          ...(sanitized.bootId ? { bootId: sanitized.bootId } : {}),
        });
        return;
      }
      throw new HeadlessHostRegistryError(
        'RECOVERY_VAULT_UNAVAILABLE',
        'Failed to persist headless host recovery vault entry.',
        err,
      );
    }

    this.recoverySessions.set(hostId, {
      endpoint: sanitized.endpoint,
      recoveryToken: sanitized.recoveryToken,
      ...(sanitized.hostInstanceId ? { hostInstanceId: sanitized.hostInstanceId } : {}),
      ...(sanitized.bootId ? { bootId: sanitized.bootId } : {}),
    });
  }

  private verifyPinnedHostPublicKey(
    hostId: string,
    pairing: HeadlessHostPairingRecord,
    candidatePublicKeyPem: string,
  ): void {
    const storedPublicKeyPem = this.registry.getHostPublicKeyPem(hostId);
    if (!storedPublicKeyPem) {
      throw new HeadlessHostRegistryError(
        'HOST_IDENTITY_MISMATCH',
        `Paired host ${hostId} has no stored Ed25519 public key for identity verification.`,
      );
    }
    const stored = parseEd25519PublicKey(storedPublicKeyPem, 'HOST_IDENTITY_MISMATCH');
    const candidate = parseEd25519PublicKey(candidatePublicKeyPem, 'HOST_IDENTITY_MISMATCH');
    if (
      !timingSafeHexEqual(stored.fingerprint, pairing.keyFingerprint)
      || !timingSafeHexEqual(candidate.fingerprint, pairing.keyFingerprint)
      || !timingSafeHexEqual(candidate.fingerprint, stored.fingerprint)
    ) {
      throw new HeadlessHostRegistryError(
        'HOST_IDENTITY_MISMATCH',
        `Endpoint Ed25519 public key fingerprint does not match paired host ${hostId}.`,
      );
    }
  }

  /**
   * C3R-1: Cryptographically authenticates a candidate loopback endpoint BEFORE persisting it or
   * transmitting ANY credential (Bearer token, recovery token, or pairing key).
   */
  private async verifyHostIdentityForRebind(
    hostId: string,
    pairing: HeadlessHostPairingRecord,
    canonicalEndpoint: string,
  ): Promise<RemoteIdentityChallengeResponse> {
    const storedPublicKeyPem = this.registry.getHostPublicKeyPem(hostId);
    if (!storedPublicKeyPem || !this.transport.requestIdentityChallenge) {
      throw new HeadlessHostRegistryError(
        'HOST_IDENTITY_MISMATCH',
        `Cannot authenticate loopback endpoint rebind for host ${hostId}: Ed25519 identity challenge unavailable.`,
      );
    }
    const stored = parseEd25519PublicKey(storedPublicKeyPem, 'HOST_IDENTITY_MISMATCH');
    if (!timingSafeHexEqual(stored.fingerprint, pairing.keyFingerprint)) {
      throw new HeadlessHostRegistryError(
        'HOST_IDENTITY_MISMATCH',
        `Stored public key for host ${hostId} does not match pinned key fingerprint.`,
      );
    }

    const nonce = crypto.randomBytes(32).toString('hex');
    let response: RemoteIdentityChallengeResponse;
    try {
      response = await this.transport.requestIdentityChallenge(canonicalEndpoint, { hostId, nonce });
    } catch (err) {
      if (
        err instanceof HeadlessHostTransportError
        && (err.code === 'NON_LOOPBACK_FORBIDDEN' || err.code === 'INVALID_ENDPOINT')
      ) {
        throw err;
      }
      throw new HeadlessHostRegistryError(
        'HOST_IDENTITY_MISMATCH',
        `Loopback endpoint ${canonicalEndpoint} failed Ed25519 identity challenge for host ${hostId}.`,
        err,
      );
    }

    if (
      !response
      || typeof response !== 'object'
      || response.hostId !== hostId
      || typeof response.hostInstanceId !== 'string'
      || !response.hostInstanceId.trim()
      || typeof response.bootId !== 'string'
      || !response.bootId.trim()
      || typeof response.publicKeyPem !== 'string'
      || !response.publicKeyPem.trim()
      || typeof response.signatureBase64 !== 'string'
      || !response.signatureBase64.trim()
    ) {
      throw new HeadlessHostRegistryError(
        'HOST_IDENTITY_MISMATCH',
        `Loopback endpoint ${canonicalEndpoint} returned an invalid identity challenge payload for host ${hostId}.`,
      );
    }

    this.verifyPinnedHostPublicKey(hostId, pairing, response.publicKeyPem);
    const expectedPayload = `lattice-aspect-host-rebind-v1:${hostId}:${nonce}:${response.hostInstanceId}:${response.bootId}`;
    const { fingerprint } = verifyEd25519ChallengeSignature(
      storedPublicKeyPem,
      response.signatureBase64,
      expectedPayload,
      'HOST_IDENTITY_MISMATCH',
    );
    if (!timingSafeHexEqual(fingerprint, pairing.keyFingerprint)) {
      throw new HeadlessHostRegistryError(
        'HOST_IDENTITY_MISMATCH',
        `Verified identity key fingerprint mismatch for host ${hostId}.`,
      );
    }
    return response;
  }

  private async resolveRecoverySession(hostId: string): Promise<RecoveryHostSession | undefined> {
    const inMemory = this.recoverySessions.get(hostId);
    if (inMemory) return inMemory;
    const vaultMap = await this.loadRecoveryVaultMap();
    for (const [id, entry] of Object.entries(vaultMap)) {
      if (!this.recoverySessions.has(id)) {
        this.recoverySessions.set(id, {
          endpoint: entry.endpoint,
          recoveryToken: entry.recoveryToken,
          ...(entry.hostInstanceId ? { hostInstanceId: entry.hostInstanceId } : {}),
          ...(entry.bootId ? { bootId: entry.bootId } : {}),
        });
      }
    }
    return this.recoverySessions.get(hostId);
  }

  private getSessionOrThrow(hostId: string, requiredScope?: string): ActiveHostSession {
    const pairing = this.registry.getPairing(hostId);
    if (!pairing) {
      throw new HeadlessHostRegistryError('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
    }
    if (pairing.status === 'revoked') {
      throw new HeadlessHostRegistryError('HOST_REVOKED', `Headless host has been revoked: ${hostId}`);
    }
    if (pairing.status !== 'paired') {
      throw new HeadlessHostRegistryError('HOST_NOT_PAIRED', `Headless host is not paired: ${hostId}`);
    }
    const session = this.sessions.get(hostId);
    if (!session) {
      throw new HeadlessHostRegistryError('HOST_NOT_PAIRED', `Headless host ${hostId} has no active loopback session.`);
    }
    const verified = this.registry.verifySessionToken(session.sessionToken, requiredScope);
    if (verified.hostId !== hostId) {
      throw new HeadlessHostRegistryError('TOKEN_INVALID', `Active session token does not belong to host ${hostId}.`);
    }
    return session;
  }

  private hasValidActiveSession(hostId: string): boolean {
    const session = this.sessions.get(hostId);
    if (!session) return false;
    try {
      const verified = this.registry.verifySessionToken(session.sessionToken);
      return verified.hostId === hostId;
    } catch {
      return false;
    }
  }

  /**
   * Attaches an in-memory session or narrowly scoped recovery token for an already-paired host
   * (for example after coordinator restart when plaintext tokens were intentionally not persisted in SQLite).
   */
  attachSession(hostId: string, input: AttachHostSessionInput): void {
    const pairing = this.registry.getPairing(hostId);
    if (!pairing) {
      throw new HeadlessHostRegistryError('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
    }
    const parsedUrl = assertLoopbackEndpointUrl(input.endpoint);
    const canonicalEndpoint = `${parsedUrl.protocol}//${parsedUrl.host}`;

    if (input.sessionToken) {
      const verified = this.registry.verifySessionToken(input.sessionToken);
      if (verified.hostId !== hostId) {
        throw new HeadlessHostRegistryError('TOKEN_INVALID', `Session token belongs to ${verified.hostId}, not ${hostId}.`);
      }
      this.sessions.set(hostId, {
        endpoint: canonicalEndpoint,
        sessionToken: input.sessionToken,
        ...(input.bootId ? { bootId: input.bootId } : {}),
        ...(input.hostInstanceId ? { hostInstanceId: input.hostInstanceId } : {}),
      });
    }
    if (input.recoveryToken) {
      this.recoverySessions.set(hostId, {
        endpoint: canonicalEndpoint,
        recoveryToken: input.recoveryToken,
        ...(input.bootId ? { bootId: input.bootId } : {}),
        ...(input.hostInstanceId ? { hostInstanceId: input.hostInstanceId } : {}),
      });
    }
  }

  async openSshTunnel(
    hostId: string,
    config: SshLoopbackTunnelConfig,
    options: SshLoopbackTunnelOptions = {},
  ): Promise<SshLoopbackTunnel> {
    return await this.sshTunnelManager.openTunnel(hostId, config, {
      ...options,
      onUnexpectedExit: (info) => {
        try {
          const pairing = this.registry.getPairing(hostId);
          if (pairing && pairing.status === 'paired') {
            this.executionHost.markUnreachable(
              hostId,
              `SSH loopback tunnel exited unexpectedly (code=${String(info.code)}, signal=${String(info.signal)}).`,
            );
          }
        } catch {
          // Ignore if host is not yet paired or already revoked.
        }
        options.onUnexpectedExit?.(info);
      },
    });
  }

  closeSshTunnel(hostId: string, options?: { readonly timeoutMs?: number }): Promise<SshTunnelStopResult | undefined> {
    return this.sshTunnelManager.closeTunnel(hostId, options);
  }

  async pairLoopbackHost(input: PairLoopbackHostInput): Promise<PairLoopbackHostResult> {
    const parsedUrl = assertLoopbackEndpointUrl(input.endpoint);
    const canonicalEndpoint = `${parsedUrl.protocol}//${parsedUrl.host}`;
    const pairingKey = typeof input.pairingKey === 'string' ? input.pairingKey.trim() : '';
    if (!pairingKey) {
      throw new HeadlessHostRegistryError('INVALID_PAIRING_INPUT', 'Pairing key must be a non-empty string.');
    }

    const challenge = this.registry.initiatePairing({
      ...(input.hostId ? { hostId: input.hostId } : {}),
      label: input.label,
      transport: input.transport ?? this.transport.transportKind,
      endpoint: canonicalEndpoint,
      allowedRoots: input.allowedRoots,
      ...(input.remotePlatform ? { remotePlatform: input.remotePlatform } : {}),
    });

    const signed = await this.transport.requestPairingChallenge(canonicalEndpoint, {
      pairingKey,
      hostId: challenge.hostId,
      challengeId: challenge.challengeId,
      challengePayload: challenge.challengePayload,
    });

    const paired = this.registry.completePairing({
      challengeId: challenge.challengeId,
      publicKeyPem: signed.publicKeyPem,
      signatureBase64: signed.signatureBase64,
      capabilities: signed.capabilities,
    });

    const ttl = input.tokenTtlSeconds ?? this.defaultTokenTtlSeconds;
    const issued = this.registry.issueSessionToken(paired.hostId, ['execute', 'artifact'], ttl);
    const recoveryToken = `lhr_${crypto.randomBytes(32).toString('hex')}`;

    let activated;
    try {
      activated = await this.transport.activatePairing(canonicalEndpoint, {
        pairingKey,
        hostId: paired.hostId,
        sessionToken: issued.token,
        fencingEpoch: issued.fencingEpoch,
        allowedRoots: paired.allowedRoots,
        tokenExpiresAt: issued.expiresAt,
        recoveryToken,
      });
    } catch (err) {
      this.registry.revokeHost(paired.hostId, 'Pairing activation failed on loopback host');
      throw err;
    }

    // Re-check live pairing status across async activation boundary (fail closed if revoked mid-activation).
    const postPairing = this.registry.getPairing(paired.hostId);
    if (!postPairing || postPairing.status !== 'paired') {
      throw new HeadlessHostRegistryError('HOST_REVOKED', `Headless host ${paired.hostId} was revoked during pairing activation.`);
    }

    const bootId = activated.bootId ?? signed.bootId;
    const hostInstanceId = activated.hostInstanceId ?? signed.hostInstanceId;

    // C3R-1: Persist recovery proof durably BEFORE admitting the active execution session.
    try {
      await this.persistRecoveryVaultEntry(paired.hostId, {
        endpoint: canonicalEndpoint,
        recoveryToken,
        ...(hostInstanceId ? { hostInstanceId } : {}),
        ...(bootId ? { bootId } : {}),
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      this.sessions.delete(paired.hostId);
      this.registry.revokeSessionToken(issued.tokenHash);
      throw err;
    }

    this.sessions.set(paired.hostId, {
      endpoint: canonicalEndpoint,
      sessionToken: issued.token,
      ...(bootId ? { bootId } : {}),
      ...(hostInstanceId ? { hostInstanceId } : {}),
    });

    return {
      host: paired,
      capabilities: signed.capabilities,
    };
  }

  async revokeHost(hostId: string, reason: string): Promise<RevokeHostResult> {
    const session = this.sessions.get(hostId);
    this.sessions.delete(hostId);

    const revoked = this.registry.revokeHost(hostId, reason);
    let remoteNotified = false;
    let credentialsRevoked = false;
    let remoteEvidence: readonly OperationRevocationEvidence[] | undefined;

    if (session) {
      try {
        const res = await this.transport.revokeHost(session.endpoint, session.sessionToken, reason);
        remoteNotified = res.revoked === true;
        credentialsRevoked = res.credentialsRevoked ?? remoteNotified;
        if (Array.isArray(res.operations)) {
          remoteEvidence = res.operations;
        }
      } catch {
        remoteNotified = false;
        credentialsRevoked = false;
        remoteEvidence = undefined;
      }
    }

    // Truthful BC-1 custody: NEVER equate HTTP revoke ACK with confirmed stop!
    // Only operations with explicit per-operation verified termination evidence transition to 'stopped'.
    this.executionHost.markHostRevokedOperations(hostId, reason, remoteEvidence);

    const opsForHost = this.executionHost.listOperations(hostId);
    const allTerminated = opsForHost.every(
      (op) => op.state === 'completed' || op.state === 'failed' || op.state === 'stopped' || op.state === 'not_received',
    );
    if (allTerminated) {
      await this.sshTunnelManager.closeTunnel(hostId).catch(() => undefined);
    }

    return {
      host: revoked,
      remoteNotified,
      credentialsRevoked,
      operations: remoteEvidence ?? [],
      allTerminated,
    };
  }

  async bumpFencingEpoch(hostId: string): Promise<{ readonly hostId: string; readonly fencingEpoch: number }> {
    const session = this.getSessionOrThrow(hostId);
    const oldToken = session.sessionToken;
    const nextEpoch = this.registry.bumpFencingEpoch(hostId);
    const issued = this.registry.issueSessionToken(hostId, ['execute', 'artifact'], this.defaultTokenTtlSeconds);

    try {
      await this.transport.rotateEpoch(session.endpoint, oldToken, {
        newSessionToken: issued.token,
        newFencingEpoch: nextEpoch,
        newTokenExpiresAt: issued.expiresAt,
      });
    } catch (err) {
      if (err instanceof HeadlessHostTransportError && (err.code === 'TRANSPORT_UNREACHABLE' || err.code === 'TRANSPORT_TIMEOUT')) {
        this.executionHost.markUnreachable(hostId, err.message);
      }
      throw err;
    }

    // Re-check live pairing status & epoch across async rotation boundary.
    const postPairing = this.registry.getPairing(hostId);
    if (!postPairing || postPairing.status === 'revoked') {
      this.sessions.delete(hostId);
      throw new HeadlessHostRegistryError('HOST_REVOKED', `Headless host ${hostId} was revoked during epoch rotation.`);
    }
    if (postPairing.fencingEpoch === nextEpoch && this.sessions.get(hostId) === session) {
      session.sessionToken = issued.token;
    }
    return { hostId, fencingEpoch: nextEpoch };
  }

  async submitOperation(input: SubmitRemoteOperationInput): Promise<HeadlessOperationRecord> {
    const session = this.getSessionOrThrow(input.hostId);
    const pairing = this.registry.getPairing(input.hostId)!;
    const fencingEpoch = input.fencingEpoch ?? pairing.fencingEpoch;

    // BC-2: Write durable `'submitting'` intent to SQLite BEFORE sending remote HTTP request
    // (NEVER mark `'running'` before remote ACK!).
    const op = this.executionHost.submitOperation({
      operationId: input.operationId,
      orderingScope: input.orderingScope,
      hostId: input.hostId,
      sessionToken: session.sessionToken,
      fencingEpoch,
      provider: input.provider,
      worktreePath: input.worktreePath,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.mutating !== undefined ? { mutating: input.mutating } : {}),
      ...(input.env ? { env: input.env } : {}),
      ...(input.mounts ? { mounts: input.mounts } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      initialState: 'submitting',
      ...(session.bootId ? { remoteBootId: session.bootId } : {}),
      ...(session.hostInstanceId ? { hostInstanceId: session.hostInstanceId } : {}),
    });

    try {
      const remote = await this.transport.submitOperation(session.endpoint, session.sessionToken, {
        operationId: op.operationId,
        orderingScope: op.orderingScope,
        hostId: op.hostId,
        fencingEpoch: op.fencingEpoch,
        provider: op.provider,
        worktreePath: op.worktreePath,
        cwd: op.cwd,
        mutating: op.mutating,
        ...(input.env ? { env: input.env } : {}),
        ...(input.mounts ? { mounts: input.mounts } : {}),
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
      });
      if (remote.bootId) session.bootId = remote.bootId;
      if (remote.hostInstanceId) session.hostInstanceId = remote.hostInstanceId;
      const confirmed = this.executionHost.confirmRemoteOperationAccepted(op.operationId, {
        state: remote.state,
        events: remote.events,
        bootId: remote.bootId,
        hostInstanceId: remote.hostInstanceId,
        processIdentity: remote.processIdentity,
      });
      const livePairing = this.registry.getPairing(op.hostId);
      if (livePairing && livePairing.status === 'paired') {
        this.registry.recordHeartbeat(op.hostId, { markOnline: true });
      }
      return confirmed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof HeadlessHostTransportError && err.code === 'REMOTE_HTTP_ERROR') {
        const remoteTermStatus = err.remoteBody?.terminationStatus;
        const remoteVerified = err.remoteBody?.verified === true;
        const remotePid = extractRemoteProcessIdentity(err.remoteBody);

        if (remoteTermStatus === 'termination_uncertain') {
          this.executionHost.markOperationTerminationUncertain(op.operationId, msg, remotePid, err.remoteCode);
        } else if (remoteTermStatus === 'confirmed_stopped' && remoteVerified) {
          const current = this.executionHost.getOperation(op.operationId);
          if (current && current.state !== 'stopped' && current.state !== 'uncertain_unreachable') {
            try {
              this.executionHost.appendOperationEvent(op.operationId, 'stopped', { reason: msg, verified: true }, msg, remotePid);
            } catch {
              // Ignore secondary journal append failure.
            }
          }
        } else if (err.statusCode !== undefined && err.statusCode >= 400 && err.statusCode < 500) {
          // Deterministic pre-execution 4xx refusal (allowlist, stale epoch, capacity 429, etc.) -> failed cleanly.
          const current = this.executionHost.getOperation(op.operationId);
          const pairingNow = this.registry.getPairing(op.hostId);
          if (pairingNow?.status !== 'revoked' && current && current.state !== 'stopped' && current.state !== 'uncertain_unreachable') {
            try {
              this.executionHost.appendOperationEvent(op.operationId, 'failed', { error: msg, code: err.remoteCode }, msg);
            } catch {
              // Ignore secondary journal append failure.
            }
          }
        } else {
          // 5xx or ambiguous HTTP error after send: conservatively uncertain_unreachable!
          this.executionHost.markOperationUncertain(op.operationId, msg, { markHostUnreachable: false });
        }
      } else {
        // Post-await transport drop, timeout, invalid/truncated response, or unexpected error:
        // NEVER assume no remote side effect occurred -> conservatively mark uncertain_unreachable!
        const isTransportDrop = err instanceof HeadlessHostTransportError
          && (err.code === 'TRANSPORT_UNREACHABLE' || err.code === 'TRANSPORT_TIMEOUT');
        if (isTransportDrop) {
          try {
            this.executionHost.markUnreachable(op.hostId, msg);
          } catch {
            this.executionHost.markOperationUncertain(op.operationId, msg, { markHostUnreachable: false });
          }
        } else {
          this.executionHost.markOperationUncertain(op.operationId, msg, { markHostUnreachable: false });
        }
      }
      throw err;
    }
  }

  private applyStopOutcome(
    operationId: string,
    reason: string,
    remote: RemoteStopOperationResponse,
  ): StopRemoteOperationResult {
    const existing = this.executionHost.getOperation(operationId);
    const hostIdentityMismatch = Boolean(
      existing
      && (
        (remote.hostId !== undefined && remote.hostId.trim() !== existing.hostId)
        || (existing.hostInstanceId && (!remote.hostInstanceId || remote.hostInstanceId.trim() !== existing.hostInstanceId))
      ),
    );
    const confirmed = !hostIdentityMismatch && remote.stopped && remote.identityVerified;
    const alreadyTerminal = !hostIdentityMismatch && !remote.stopped && (remote.state === 'completed' || remote.state === 'failed');
    const recoveredStatus: RemoteOperationQueryResult['status'] = confirmed
      ? 'stopped'
      : alreadyTerminal
        ? remote.state
        : 'termination_uncertain';
    const updated = this.executionHost.applyRecoveredOperationState(operationId, {
      status: recoveredStatus,
      events: remote.events,
      error: confirmed
        ? reason
        : alreadyTerminal
          ? undefined
          : `Stop unconfirmed (${remote.reason}): ${reason}`,
      processIdentity: remote.processIdentity,
      ...(remote.hostId !== undefined ? { hostId: remote.hostId } : {}),
      ...(remote.hostInstanceId !== undefined ? { hostInstanceId: remote.hostInstanceId } : {}),
      ...(remote.bootId !== undefined ? { bootId: remote.bootId } : {}),
      ...(remote.fencingEpoch !== undefined ? { fencingEpoch: remote.fencingEpoch } : {}),
    });
    if (hostIdentityMismatch) {
      return {
        operationId,
        status: updated.state,
        stopped: false,
        verified: false,
        identityVerified: false,
        reason: 'host_identity_mismatch',
        operation: updated,
      };
    }
    return {
      operationId,
      status: confirmed ? 'stopped' : alreadyTerminal ? remote.state : (remote.status ?? updated.state),
      stopped: remote.stopped,
      verified: remote.verified ?? remote.identityVerified,
      identityVerified: remote.identityVerified,
      reason: remote.reason,
      operation: updated,
    };
  }

  async syncOperation(operationId: string): Promise<HeadlessOperationRecord> {
    const existing = this.executionHost.getOperation(operationId);
    if (!existing) {
      throw new HeadlessExecutionHostError('OPERATION_NOT_FOUND', `Unknown headless operation: ${operationId}`);
    }
    const session = this.getValidActiveSession(existing.hostId);

    if (session) {
      try {
        const remote = await this.transport.queryOperation(
          session.endpoint,
          session.sessionToken,
          operationId,
          existing.lastSeq,
        );
        if (remote.artifacts) {
          this.remoteArtifactsByOp.set(operationId, remote.artifacts);
        }
        return this.executionHost.applyRecoveredOperationState(operationId, remote);
      } catch (err) {
        if (err instanceof HeadlessHostTransportError && (err.code === 'TRANSPORT_UNREACHABLE' || err.code === 'TRANSPORT_TIMEOUT')) {
          try {
            this.executionHost.markUnreachable(existing.hostId, err.message);
          } catch {
            this.executionHost.markOperationUncertain(operationId, err.message, { markHostUnreachable: false });
          }
          return this.executionHost.getOperation(operationId) ?? existing;
        }
        if (
          err instanceof HeadlessHostTransportError
          && err.code === 'REMOTE_HTTP_ERROR'
          && err.remoteCode
          && RETRYABLE_AUTH_REMOTE_CODES.has(err.remoteCode)
          && this.transport.queryOperationWithRecovery
        ) {
          const recovery = await this.resolveRecoverySession(existing.hostId);
          if (recovery) {
            return await this.recoverOperationStatus(operationId);
          }
        }
        throw err;
      }
    }

    if (this.transport.queryOperationWithRecovery) {
      const recovery = await this.resolveRecoverySession(existing.hostId);
      if (recovery) {
        return await this.recoverOperationStatus(operationId);
      }
    }
    return existing;
  }

  async pullOperationArtifacts(operationId: string): Promise<readonly StoredHeadlessArtifact[]> {
    const op = await this.syncOperation(operationId);
    const session = this.getSessionOrThrow(op.hostId);
    const specs = this.remoteArtifactsByOp.get(operationId) ?? [];
    const stored: StoredHeadlessArtifact[] = [];

    for (const spec of specs) {
      const pulled = await this.transport.pullArtifact(session.endpoint, session.sessionToken, operationId, spec.artifactId);
      if (!pulled.spec || pulled.spec.artifactId !== spec.artifactId) {
        throw new HeadlessExecutionHostError(
          'ARTIFACT_INVALID_SPEC',
          `Remote host returned mismatched artifactId "${String(pulled.spec?.artifactId)}" (expected "${spec.artifactId}").`,
        );
      }
      if (pulled.spec.sha256 !== spec.sha256) {
        throw new HeadlessExecutionHostError(
          'ARTIFACT_DIGEST_MISMATCH',
          `Remote host returned mismatched artifact sha256 "${String(pulled.spec.sha256)}" (expected "${spec.sha256}") for ${spec.artifactId}.`,
        );
      }
      const bytes = Buffer.from(pulled.contentBase64, 'base64');
      const saved = this.executionHost.verifyAndStoreArtifact({
        spec: pulled.spec,
        bytes,
        kind: 'report',
        sessionToken: session.sessionToken,
        hostId: op.hostId,
      });
      stored.push(saved);
    }

    return stored;
  }

  async stopOperation(
    operationId: string,
    reason = 'Stopped by owner',
  ): Promise<StopRemoteOperationResult> {
    const op = this.executionHost.getOperation(operationId);
    if (!op) {
      throw new HeadlessExecutionHostError('OPERATION_NOT_FOUND', `Unknown headless operation: ${operationId}`);
    }
    const session = this.getValidActiveSession(op.hostId);

    if (session) {
      try {
        const remote = await this.transport.stopOperation(
          session.endpoint,
          session.sessionToken,
          operationId,
          reason,
        );
        return this.applyStopOutcome(operationId, reason, remote);
      } catch (err) {
        if (
          err instanceof HeadlessHostTransportError
          && err.code === 'REMOTE_HTTP_ERROR'
          && err.remoteCode
          && RETRYABLE_AUTH_REMOTE_CODES.has(err.remoteCode)
          && this.transport.stopOperationWithRecovery
        ) {
          const recovery = await this.resolveRecoverySession(op.hostId);
          if (recovery) {
            return await this.recoverStopOperation(operationId, reason);
          }
        }
        throw err;
      }
    }

    if (this.transport.stopOperationWithRecovery) {
      const recovery = await this.resolveRecoverySession(op.hostId);
      if (recovery) {
        return await this.recoverStopOperation(operationId, reason);
      }
    }

    // Fail closed with the exact registry error when neither active session nor recovery proof is available.
    this.getSessionOrThrow(op.hostId);
    throw new HeadlessHostRegistryError('HOST_NOT_PAIRED', `Headless host ${op.hostId} has no active loopback session.`);
  }

  /**
   * Narrowly scoped verified status recovery usable even after coordinator restart, execution token expiry,
   * or host revocation (via OS-protected `SecretStore`), without ever restoring execution authority (BC-1 / C2R-1).
   * Credentials are ONLY sent to the host's authenticated paired/rebound endpoint (C3R-1).
   */
  async recoverOperationStatus(operationId: string): Promise<HeadlessOperationRecord> {
    const op = this.executionHost.getOperation(operationId);
    if (!op) {
      throw new HeadlessExecutionHostError('OPERATION_NOT_FOUND', `Unknown headless operation: ${operationId}`);
    }
    const recovery = await this.resolveRecoverySession(op.hostId);
    if (!recovery || !this.transport.queryOperationWithRecovery) {
      throw new HeadlessHostRegistryError('TOKEN_INVALID', `No verified recovery proof available for host ${op.hostId}.`);
    }
    const remote = await this.transport.queryOperationWithRecovery(
      recovery.endpoint,
      recovery.recoveryToken,
      operationId,
      op.lastSeq,
    );
    if (remote.artifacts) {
      this.remoteArtifactsByOp.set(operationId, remote.artifacts);
    }
    return this.executionHost.applyRecoveredOperationState(operationId, remote);
  }

  /**
   * Narrowly scoped verified Stop recovery usable even after coordinator restart, execution token expiry,
   * or host revocation (via OS-protected `SecretStore`), without ever restoring execution authority (BC-1 / C2R-1).
   * Credentials are ONLY sent to the host's authenticated paired/rebound endpoint (C3R-1).
   */
  async recoverStopOperation(
    operationId: string,
    reason = 'Recovery stop by owner',
  ): Promise<StopRemoteOperationResult> {
    const op = this.executionHost.getOperation(operationId);
    if (!op) {
      throw new HeadlessExecutionHostError('OPERATION_NOT_FOUND', `Unknown headless operation: ${operationId}`);
    }
    const recovery = await this.resolveRecoverySession(op.hostId);
    if (!recovery || !this.transport.stopOperationWithRecovery) {
      throw new HeadlessHostRegistryError('TOKEN_INVALID', `No verified recovery proof available for host ${op.hostId}.`);
    }
    const remote = await this.transport.stopOperationWithRecovery(
      recovery.endpoint,
      recovery.recoveryToken,
      operationId,
      reason,
    );
    return this.applyStopOutcome(operationId, reason, remote);
  }

  disconnectHost(hostId: string, reason = 'Host marked unreachable'): MarkUnreachableResult {
    return this.executionHost.markUnreachable(hostId, reason);
  }

  async reconnectHost(hostId: string, options: ReconnectHostOptions = {}): Promise<CoordinatorReconnectHostResult> {
    const pairing = this.registry.getPairing(hostId);
    if (!pairing) {
      throw new HeadlessHostRegistryError('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
    }
    if (pairing.status === 'revoked') {
      throw new HeadlessHostRegistryError('HOST_REVOKED', `Refusing to reconnect revoked host: ${hostId}`);
    }
    if (pairing.status !== 'paired') {
      throw new HeadlessHostRegistryError('HOST_NOT_PAIRED', `Headless host is not paired: ${hostId}`);
    }

    const endpointOverride = normalizeOptionalLoopbackEndpoint(options.endpoint);
    const pairingKey = typeof options.pairingKey === 'string' ? options.pairingKey.trim() : '';

    // C3R-1: Whenever a loopback endpoint is supplied for rebinding (or explicit pairingKey reattach),
    // cryptographically authenticate the target endpoint via unauthenticated Ed25519 POST /v1/identity/challenge
    // BEFORE persisting the endpoint or transmitting ANY credential (Bearer token, recovery token, or pairingKey).
    let verifiedIdentity: RemoteIdentityChallengeResponse | undefined;
    if (endpointOverride) {
      verifiedIdentity = await this.verifyHostIdentityForRebind(hostId, pairing, endpointOverride);
      const postIdentityPairing = this.registry.getPairing(hostId);
      if (!postIdentityPairing || postIdentityPairing.status !== 'paired') {
        throw new HeadlessHostRegistryError('HOST_REVOKED', `Headless host ${hostId} is no longer paired.`);
      }
    }

    // 1. Explicit owner re-attachment with fresh pairingKey on a non-revoked host:
    //    bypasses recovery-only mode, bumps fencing epoch, and activates a fresh execution session.
    if (pairingKey) {
      const existingRecovery = await this.resolveRecoverySession(hostId);
      const rawTargetEndpoint = endpointOverride
        ?? this.sessions.get(hostId)?.endpoint
        ?? existingRecovery?.endpoint
        ?? this.registry.getHostEndpoint(hostId)
        ?? '';
      const parsedTarget = assertLoopbackEndpointUrl(rawTargetEndpoint);
      const canonicalEndpoint = `${parsedTarget.protocol}//${parsedTarget.host}`;

      if (!verifiedIdentity) {
        verifiedIdentity = await this.verifyHostIdentityForRebind(hostId, pairing, canonicalEndpoint);
      }

      const challengeId = `chal_reattach_${crypto.randomBytes(12).toString('hex')}`;
      const nonce = crypto.randomBytes(32).toString('hex');
      const challengePayload = `lattice-aspect-host-reattach-v1:${challengeId}:${hostId}:${nonce}`;

      const signed = await this.transport.requestPairingChallenge(canonicalEndpoint, {
        pairingKey,
        hostId,
        challengeId,
        challengePayload,
      });
      this.verifyPinnedHostPublicKey(hostId, pairing, signed.publicKeyPem);
      verifyEd25519ChallengeSignature(signed.publicKeyPem, signed.signatureBase64, challengePayload, 'HOST_IDENTITY_MISMATCH');

      const postChallengePairing = this.registry.getPairing(hostId);
      if (!postChallengePairing || postChallengePairing.status !== 'paired') {
        throw new HeadlessHostRegistryError('HOST_REVOKED', `Headless host ${hostId} is no longer paired.`);
      }

      const nextEpoch = this.registry.bumpFencingEpoch(hostId);
      const ttl = options.tokenTtlSeconds ?? this.defaultTokenTtlSeconds;
      const issued = this.registry.issueSessionToken(hostId, ['execute', 'artifact'], ttl);
      const recoveryToken = `lhr_${crypto.randomBytes(32).toString('hex')}`;

      let activated;
      try {
        activated = await this.transport.activatePairing(canonicalEndpoint, {
          pairingKey,
          hostId,
          sessionToken: issued.token,
          fencingEpoch: issued.fencingEpoch,
          allowedRoots: postChallengePairing.allowedRoots,
          tokenExpiresAt: issued.expiresAt,
          recoveryToken,
        });
      } catch (err) {
        this.sessions.delete(hostId);
        this.registry.revokeSessionToken(issued.tokenHash);
        throw err;
      }

      const postActivatePairing = this.registry.getPairing(hostId);
      if (!postActivatePairing || postActivatePairing.status !== 'paired') {
        this.sessions.delete(hostId);
        this.registry.revokeSessionToken(issued.tokenHash);
        throw new HeadlessHostRegistryError('HOST_REVOKED', `Headless host ${hostId} was revoked during session re-attachment.`);
      }

      const bootId = activated.bootId ?? signed.bootId ?? verifiedIdentity.bootId;
      const hostInstanceId = activated.hostInstanceId ?? signed.hostInstanceId ?? verifiedIdentity.hostInstanceId;

      // C3R-1: Persist recovery proof durably BEFORE admitting the re-attached execution session.
      try {
        await this.persistRecoveryVaultEntry(hostId, {
          endpoint: canonicalEndpoint,
          recoveryToken,
          ...(hostInstanceId ? { hostInstanceId } : {}),
          ...(bootId ? { bootId } : {}),
          updatedAt: new Date().toISOString(),
        });
      } catch (err) {
        this.sessions.delete(hostId);
        this.registry.revokeSessionToken(issued.tokenHash);
        throw err;
      }

      this.registry.updateHostEndpoint(hostId, canonicalEndpoint);
      this.sessions.set(hostId, {
        endpoint: canonicalEndpoint,
        sessionToken: issued.token,
        ...(bootId ? { bootId } : {}),
        ...(hostInstanceId ? { hostInstanceId } : {}),
      });

      const recon = await this.executionHost.reconcileOnReconnect(hostId, async (operationId, afterSeq) => {
        const remote = await this.transport.queryOperation(canonicalEndpoint, issued.token, operationId, afterSeq);
        if (remote.artifacts) {
          this.remoteArtifactsByOp.set(operationId, remote.artifacts);
        }
        return remote;
      });
      return {
        ...recon,
        mode: 'session_reattached',
        executionRestored: true,
        fencingEpoch: nextEpoch,
      };
    }

    // 2. Active verified execution session available -> full reconnect & reconciliation.
    const activeSession = this.getValidActiveSession(hostId);
    if (activeSession) {
      let targetEndpoint = activeSession.endpoint;
      if (endpointOverride && verifiedIdentity) {
        const existingRecovery = await this.resolveRecoverySession(hostId);
        if (existingRecovery) {
          const nextHostInstanceId = verifiedIdentity.hostInstanceId ?? existingRecovery.hostInstanceId;
          const nextBootId = verifiedIdentity.bootId ?? existingRecovery.bootId;
          await this.persistRecoveryVaultEntry(hostId, {
            endpoint: endpointOverride,
            recoveryToken: existingRecovery.recoveryToken,
            ...(nextHostInstanceId ? { hostInstanceId: nextHostInstanceId } : {}),
            ...(nextBootId ? { bootId: nextBootId } : {}),
            updatedAt: new Date().toISOString(),
          });
        }
        this.registry.updateHostEndpoint(hostId, endpointOverride);
        this.sessions.set(hostId, {
          ...activeSession,
          endpoint: endpointOverride,
          ...(verifiedIdentity.bootId ? { bootId: verifiedIdentity.bootId } : {}),
          ...(verifiedIdentity.hostInstanceId ? { hostInstanceId: verifiedIdentity.hostInstanceId } : {}),
        });
        targetEndpoint = endpointOverride;
      }

      const recon = await this.executionHost.reconcileOnReconnect(hostId, async (operationId, afterSeq) => {
        const remote = await this.transport.queryOperation(targetEndpoint, activeSession.sessionToken, operationId, afterSeq);
        if (remote.artifacts) {
          this.remoteArtifactsByOp.set(operationId, remote.artifacts);
        }
        return remote;
      });
      return {
        ...recon,
        mode: 'active_session',
        executionRestored: true,
        fencingEpoch: pairing.fencingEpoch,
      };
    }

    // 3. Session missing/expired (e.g. after coordinator restart or token expiry) -> scoped recovery-only
    //    reconciliation via OS-protected SecretStore (NEVER restores execution authority!).
    if (this.transport.queryOperationWithRecovery) {
      const recovery = await this.resolveRecoverySession(hostId);
      if (recovery) {
        let targetEndpoint = recovery.endpoint;
        if (endpointOverride && verifiedIdentity) {
          const nextHostInstanceId = verifiedIdentity.hostInstanceId ?? recovery.hostInstanceId;
          const nextBootId = verifiedIdentity.bootId ?? recovery.bootId;
          await this.persistRecoveryVaultEntry(hostId, {
            endpoint: endpointOverride,
            recoveryToken: recovery.recoveryToken,
            ...(nextHostInstanceId ? { hostInstanceId: nextHostInstanceId } : {}),
            ...(nextBootId ? { bootId: nextBootId } : {}),
            updatedAt: new Date().toISOString(),
          });
          this.registry.updateHostEndpoint(hostId, endpointOverride);
          targetEndpoint = endpointOverride;
        }

        const recon = await this.executionHost.reconcileOnReconnect(
          hostId,
          async (operationId, afterSeq) => {
            const remote = await this.transport.queryOperationWithRecovery!(
              targetEndpoint,
              recovery.recoveryToken,
              operationId,
              afterSeq,
            );
            if (remote.artifacts) {
              this.remoteArtifactsByOp.set(operationId, remote.artifacts);
            }
            return remote;
          },
          { markOnlineOnClear: false },
        );
        return {
          ...recon,
          hostOnline: false,
          mode: 'recovery_only',
          executionRestored: false,
          fencingEpoch: pairing.fencingEpoch,
        };
      }
    }

    // Fail closed with the exact registry auth error when neither active session nor recovery proof exists.
    this.getSessionOrThrow(hostId);
    throw new HeadlessHostRegistryError('HOST_NOT_PAIRED', `Headless host ${hostId} has no active loopback session.`);
  }

  listHostsWithState(): HeadlessHostStateEntry[] {
    const pairings = this.registry.listPairings();
    const statusRows = this.registry.db.rawDb.prepare(
      'SELECT id, status FROM execution_hosts',
    ).all() as unknown as Array<{ id: string; status: 'online' | 'offline' | 'degraded' | 'revoked' }>;
    const statusById = new Map(statusRows.map((r) => [r.id, r.status] as const));

    return pairings.map((p) => {
      const hostStatus = statusById.get(p.hostId);
      const hasActiveSession = this.hasValidActiveSession(p.hostId);
      let connectivity: HeadlessHostConnectivity;
      if (p.status === 'revoked' || hostStatus === 'revoked') {
        connectivity = 'revoked';
      } else if (hostStatus === 'offline' || this.executionHost.isHostUnreachable(p.hostId)) {
        connectivity = 'unreachable';
      } else if (hostStatus === 'degraded') {
        connectivity = 'degraded';
      } else if (p.status !== 'paired') {
        connectivity = 'unknown';
      } else if (!hasActiveSession) {
        // BC-2: NEVER report 'online' for a paired host with no active verified session!
        connectivity = 'disconnected';
      } else if (hostStatus === 'online' && Boolean(p.lastHeartbeatAt)) {
        connectivity = 'online';
      } else {
        connectivity = 'unknown';
      }
      return {
        ...p,
        connectivity,
        hasActiveSession,
      };
    });
  }

  getStatus(): HeadlessHostCoordinatorStatus {
    return {
      summary: this.executionHost.getStatusSummary({ enabled: true }),
      hosts: this.listHostsWithState(),
      operations: this.executionHost.listOperations(),
    };
  }

  async shutdown(options: { readonly timeoutMs?: number } = {}): Promise<HeadlessHostCoordinatorShutdownResult> {
    const clearedSessions = this.sessions.size;
    this.sessions.clear();
    this.recoverySessions.clear();
    this.remoteArtifactsByOp.clear();
    const closed = await this.sshTunnelManager.closeAll(options);
    return {
      closedTunnels: closed.closedCount,
      allTunnelsStopped: closed.allStopped,
      clearedSessions,
    };
  }

  dispose(): void {
    this.sessions.clear();
    this.recoverySessions.clear();
    this.remoteArtifactsByOp.clear();
    void this.sshTunnelManager.closeAll().catch(() => undefined);
  }
}
