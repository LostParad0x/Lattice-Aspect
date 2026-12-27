import crypto from 'node:crypto';
import type { LatticeDb } from '../db/lattice-db.js';
import {
  HeadlessHostTransportSchema,
  type HeadlessHostCapabilities,
  type HeadlessHostPairingRecord,
  type HeadlessHostPairingStatus,
  type HeadlessHostStatusSummary,
  type HeadlessHostTransport,
} from '../../shared/native-architecture-contracts.js';
import {
  assertAllowedBackend,
  ExecutionHostIdSchema,
  type AllowedBackend,
} from '../../shared/runtime-contract-v2.js';
import { validateAllowedRoots, type AllowedRootsOptions, type HeadlessRemotePlatform } from './allowlist.js';

export type HeadlessHostRegistryErrorCode =
  | 'INVALID_HOST_ID'
  | 'INVALID_PAIRING_INPUT'
  | 'CHALLENGE_NOT_FOUND'
  | 'CHALLENGE_EXPIRED'
  | 'SIGNATURE_INVALID'
  | 'HOST_IDENTITY_MISMATCH'
  | 'RECOVERY_VAULT_UNAVAILABLE'
  | 'HOST_NOT_FOUND'
  | 'HOST_NOT_PAIRED'
  | 'HOST_REVOKED'
  | 'KEY_FINGERPRINT_CONFLICT'
  | 'TOKEN_INVALID'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_REVOKED'
  | 'TOKEN_SCOPE_DENIED'
  | 'STALE_FENCING_EPOCH'
  | 'UNSUPPORTED_BACKEND';

export class HeadlessHostRegistryError extends Error {
  readonly code: HeadlessHostRegistryErrorCode;

  constructor(code: HeadlessHostRegistryErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'HeadlessHostRegistryError';
    this.code = code;
  }
}

export interface HeadlessHostRegistryOptions {
  readonly now?: () => Date;
  readonly challengeTtlSeconds?: number;
  readonly allowlistOptions?: AllowedRootsOptions;
}

export interface InitiatePairingInput {
  readonly hostId?: string;
  readonly label: string;
  readonly transport: HeadlessHostTransport;
  readonly endpoint?: string;
  readonly allowedRoots: readonly string[];
  readonly remotePlatform?: HeadlessRemotePlatform;
  readonly capabilities?: Partial<HeadlessHostCapabilities>;
}

export interface PairingChallenge {
  readonly challengeId: string;
  readonly hostId: string;
  readonly nonce: string;
  readonly challengePayload: string;
  readonly expiresAt: string;
  readonly label: string;
  readonly transport: HeadlessHostTransport;
  readonly endpoint: string;
  readonly allowedRoots: readonly string[];
}

export interface CompletePairingInput {
  readonly challengeId: string;
  readonly publicKeyPem: string;
  readonly signatureBase64: string;
  readonly capabilities?: Partial<HeadlessHostCapabilities>;
}

export interface IssuedHostSessionToken {
  /** Returned once at issuance time; NEVER stored in SQLite or emitted by status/list APIs. */
  readonly token: string;
  readonly tokenHash: string;
  readonly hostId: string;
  readonly scopes: readonly string[];
  readonly fencingEpoch: number;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface VerifiedHostSessionToken {
  readonly hostId: string;
  readonly scopes: readonly string[];
  readonly fencingEpoch: number;
  readonly allowedRoots: readonly string[];
  readonly remotePlatform?: HeadlessRemotePlatform;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface HeadlessHostStatusSummaryOptions {
  readonly enabled?: boolean;
  readonly unreachableHostIds?: ReadonlySet<string>;
  readonly fallbackReason?: string;
}

interface PendingPairingChallenge extends PairingChallenge {
  readonly expiresAtMs: number;
  readonly remotePlatform?: HeadlessRemotePlatform;
  readonly initialCapabilities?: Partial<HeadlessHostCapabilities>;
}

interface HostPairingDbRow {
  readonly host_id: string;
  readonly key_fingerprint: string;
  readonly label: string;
  readonly transport: HeadlessHostTransport;
  readonly allowed_roots_json: string;
  readonly fencing_epoch: number;
  readonly status: HeadlessHostPairingStatus;
  readonly paired_at: string | null;
  readonly revoked_at: string | null;
  readonly revocation_reason: string | null;
  readonly last_heartbeat_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SessionTokenLookupRow {
  readonly token_hash: string;
  readonly host_id: string;
  readonly scopes_json: string;
  readonly token_fencing_epoch: number;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly revoked_at: string | null;
  readonly pairing_status: HeadlessHostPairingStatus;
  readonly host_status: 'online' | 'offline' | 'degraded' | 'revoked';
  readonly current_fencing_epoch: number;
  readonly allowed_roots_json: string;
  readonly capabilities_json: string;
}

const DEFAULT_CHALLENGE_TTL_SECONDS = 300;
const MAX_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
const ZERO_SHA256_BYTES = Buffer.alloc(32, 0);

function fail(code: HeadlessHostRegistryErrorCode, message: string, cause?: unknown): never {
  throw new HeadlessHostRegistryError(code, message, cause);
}

function normalizePlatform(raw?: string): 'win32' | 'darwin' | 'linux' {
  if (raw === 'win32' || raw === 'darwin' || raw === 'linux') return raw;
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
}

function toExecutionHostTransport(transport: HeadlessHostTransport): 'local_pipe' | 'local_uds' | 'ssh_tunnel' | 'mtls_tcp' {
  if (transport === 'stdio_loopback') {
    return process.platform === 'win32' ? 'local_pipe' : 'local_uds';
  }
  return transport;
}

function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function validateProviders(providers?: readonly string[]): AllowedBackend[] {
  if (!providers || providers.length === 0) return [];
  const out: AllowedBackend[] = [];
  const seen = new Set<AllowedBackend>();
  for (const raw of providers) {
    let checked: AllowedBackend;
    try {
      checked = assertAllowedBackend(raw, 'provider');
    } catch (err) {
      fail('UNSUPPORTED_BACKEND', `Headless host rejected unsupported or retired provider: ${String(raw)}`, err);
    }
    if (!seen.has(checked)) {
      seen.add(checked);
      out.push(checked);
    }
  }
  return out;
}

function parseRemotePlatformFromCapabilities(rawJson: string): HeadlessRemotePlatform | undefined {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed && typeof parsed === 'object' && 'platform' in parsed) {
      const p = (parsed as { platform?: unknown }).platform;
      if (p === 'win32' || p === 'darwin' || p === 'linux') return p;
    }
  } catch {
    // Ignore corrupt JSON.
  }
  return undefined;
}

function buildValidatedCapabilities(
  allowedRoots: readonly string[],
  partial?: Partial<HeadlessHostCapabilities>,
): HeadlessHostCapabilities {
  const providers = validateProviders(partial?.providers);
  return {
    protocolVersion: 1,
    platform: normalizePlatform(partial?.platform),
    providers,
    supportsWorktrees: partial?.supportsWorktrees ?? true,
    supportsJobCustody: partial?.supportsJobCustody ?? true,
    allowedRoots: [...allowedRoots],
  };
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    return [];
  }
}

function rowToSanitizedPairing(row: HostPairingDbRow): HeadlessHostPairingRecord {
  return {
    hostId: row.host_id,
    keyFingerprint: row.key_fingerprint,
    label: row.label,
    transport: row.transport,
    allowedRoots: parseJsonStringArray(row.allowed_roots_json),
    fencingEpoch: Number(row.fencing_epoch),
    status: row.status,
    ...(row.paired_at ? { pairedAt: row.paired_at } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    ...(row.revocation_reason ? { revocationReason: row.revocation_reason } : {}),
    ...(row.last_heartbeat_at ? { lastHeartbeatAt: row.last_heartbeat_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * LatticeDb-backed Ed25519 pairing, SHA-256 hashed capability token, fencing epoch, and revocation registry
 * for WP-6 headless execution hosts (`execution_hosts`, `host_pairings`, `host_session_tokens`).
 * Strictly local/loopback foundation (`remoteInfraDeployed: false`); NEVER persists plaintext tokens or private keys.
 */
export class HeadlessHostRegistry {
  readonly db: LatticeDb;
  private readonly now: () => Date;
  private readonly challengeTtlSeconds: number;
  private readonly allowlistOptions: AllowedRootsOptions | undefined;
  private readonly pendingChallenges = new Map<string, PendingPairingChallenge>();
  private markedSqliteOnly = false;

  constructor(db: LatticeDb, options: HeadlessHostRegistryOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.challengeTtlSeconds = options.challengeTtlSeconds ?? DEFAULT_CHALLENGE_TTL_SECONDS;
    this.allowlistOptions = options.allowlistOptions;
  }

  private pruneExpiredChallenges(nowMs: number): void {
    for (const [id, chal] of this.pendingChallenges) {
      if (chal.expiresAtMs <= nowMs) {
        this.pendingChallenges.delete(id);
      }
    }
  }

  initiatePairing(input: InitiatePairingInput): PairingChallenge {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    this.pruneExpiredChallenges(nowMs);

    const hostId = input.hostId ?? `host_${crypto.randomBytes(8).toString('hex')}`;
    if (!ExecutionHostIdSchema.safeParse(hostId).success) {
      fail('INVALID_HOST_ID', `Expected host_<id> identifier; received: ${String(hostId)}`);
    }

    const label = typeof input.label === 'string' ? input.label.trim() : '';
    if (!label || label.length > 120) {
      fail('INVALID_PAIRING_INPUT', 'Give this PC a name of up to 120 characters.');
    }

    const parsedTransport = HeadlessHostTransportSchema.safeParse(input.transport);
    if (!parsedTransport.success) {
      fail('INVALID_PAIRING_INPUT', `Unsupported headless host transport: ${String(input.transport)}`);
    }

    const remotePlatform = input.remotePlatform ?? input.capabilities?.platform;
    const allowlistOpts: AllowedRootsOptions | undefined = remotePlatform
      ? { ...this.allowlistOptions, remotePlatform }
      : this.allowlistOptions;
    const normalizedRoots = validateAllowedRoots(input.allowedRoots, allowlistOpts);
    if (input.capabilities?.providers) {
      validateProviders(input.capabilities.providers);
    }

    const endpoint = typeof input.endpoint === 'string' && input.endpoint.trim()
      ? input.endpoint.trim()
      : `loopback://${hostId}`;

    const challengeId = `chal_${crypto.randomBytes(12).toString('hex')}`;
    const nonce = crypto.randomBytes(32).toString('hex');
    const challengePayload = `lattice-aspect-host-pair-v1:${challengeId}:${hostId}:${nonce}`;
    const expiresAtMs = nowMs + this.challengeTtlSeconds * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();

    const pending: PendingPairingChallenge = {
      challengeId,
      hostId,
      nonce,
      challengePayload,
      expiresAt,
      expiresAtMs,
      label,
      transport: parsedTransport.data,
      endpoint,
      allowedRoots: normalizedRoots,
      ...(remotePlatform ? { remotePlatform } : {}),
      initialCapabilities: input.capabilities,
    };
    this.pendingChallenges.set(challengeId, pending);

    return {
      challengeId: pending.challengeId,
      hostId: pending.hostId,
      nonce: pending.nonce,
      challengePayload: pending.challengePayload,
      expiresAt: pending.expiresAt,
      label: pending.label,
      transport: pending.transport,
      endpoint: pending.endpoint,
      allowedRoots: [...pending.allowedRoots],
    };
  }

  completePairing(input: CompletePairingInput): HeadlessHostPairingRecord {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    const pending = this.pendingChallenges.get(input.challengeId);
    if (!pending) {
      fail('CHALLENGE_NOT_FOUND', `Pairing request ${input.challengeId} is missing or has already been used. Start pairing again.`);
    }
    this.pendingChallenges.delete(input.challengeId);

    if (pending.expiresAtMs <= nowMs) {
      fail('CHALLENGE_EXPIRED', `The pairing request expired at ${pending.expiresAt}. Start pairing again.`);
    }

    if (typeof input.publicKeyPem !== 'string' || !input.publicKeyPem.trim()) {
      fail('SIGNATURE_INVALID', 'The pairing request is missing its Ed25519 public key in PEM format.');
    }
    if (typeof input.signatureBase64 !== 'string' || !input.signatureBase64.trim()) {
      fail('SIGNATURE_INVALID', 'The pairing request is missing its Ed25519 signature.');
    }

    let publicKey: crypto.KeyObject;
    try {
      publicKey = crypto.createPublicKey(input.publicKeyPem);
    } catch (err) {
      fail('SIGNATURE_INVALID', 'The server sent an invalid public key in PEM format during pairing.', err);
    }

    if (publicKey.asymmetricKeyType !== 'ed25519') {
      fail('SIGNATURE_INVALID', `Pairing requires an Ed25519 public key. This key uses ${String(publicKey.asymmetricKeyType)}.`);
    }

    let verified = false;
    try {
      const signatureBuf = Buffer.from(input.signatureBase64, 'base64');
      verified = crypto.verify(null, Buffer.from(pending.challengePayload, 'utf8'), publicKey, signatureBuf);
    } catch (err) {
      fail('SIGNATURE_INVALID', 'The app couldn’t verify the Ed25519 signature.', err);
    }
    if (!verified) {
      fail('SIGNATURE_INVALID', 'The Ed25519 pairing signature doesn’t match the public key provided.');
    }

    const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
    const keyFingerprint = sha256Hex(Buffer.isBuffer(spkiDer) ? spkiDer : Buffer.from(spkiDer));
    const canonicalPublicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const mergedCaps: Partial<HeadlessHostCapabilities> = {
      ...pending.initialCapabilities,
      ...input.capabilities,
      ...(pending.remotePlatform && !input.capabilities?.platform ? { platform: pending.remotePlatform } : {}),
      allowedRoots: pending.allowedRoots,
    };
    const capabilities = buildValidatedCapabilities(pending.allowedRoots, mergedCaps);
    const execHostTransport = toExecutionHostTransport(pending.transport);

    const paired = this.db.transaction((raw) => {
      const existingHost = raw.prepare('SELECT host_id, status FROM host_pairings WHERE host_id = ?').get(pending.hostId) as
        | { host_id: string; status: HeadlessHostPairingStatus }
        | undefined;
      if (existingHost?.status === 'revoked') {
        fail('HOST_REVOKED', `Refusing to re-pair revoked host identifier: ${pending.hostId}`);
      }
      if (existingHost) {
        fail('INVALID_PAIRING_INPUT', `A server is already registered as ${pending.hostId}.`);
      }

      const existingKey = raw.prepare('SELECT host_id FROM host_pairings WHERE key_fingerprint = ?').get(keyFingerprint) as
        | { host_id: string }
        | undefined;
      if (existingKey) {
        fail('KEY_FINGERPRINT_CONFLICT', `Ed25519 key fingerprint is already paired to host ${existingKey.host_id}.`);
      }

      if (!this.markedSqliteOnly) {
        this.db.markSqliteOnlyFeature('headless_host');
      }

      raw.prepare(
        `INSERT INTO execution_hosts(id, name, transport, endpoint, status, capabilities_json, last_seen_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'online', ?, ?, ?, ?)`,
      ).run(
        pending.hostId,
        pending.label,
        execHostTransport,
        pending.endpoint,
        JSON.stringify(capabilities),
        nowIso,
        nowIso,
        nowIso,
      );

      raw.prepare(
        `INSERT INTO host_pairings(
           host_id, public_key_pem, key_fingerprint, label, transport, allowed_roots_json,
           fencing_epoch, status, paired_at, revoked_at, revocation_reason, last_heartbeat_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, 'paired', ?, NULL, NULL, ?, ?, ?)`,
      ).run(
        pending.hostId,
        canonicalPublicKeyPem,
        keyFingerprint,
        pending.label,
        pending.transport,
        JSON.stringify(pending.allowedRoots),
        nowIso,
        nowIso,
        nowIso,
        nowIso,
      );

      const inserted = raw.prepare(
        `SELECT host_id, key_fingerprint, label, transport, allowed_roots_json, fencing_epoch,
                status, paired_at, revoked_at, revocation_reason, last_heartbeat_at, created_at, updated_at
         FROM host_pairings WHERE host_id = ?`,
      ).get(pending.hostId) as unknown as HostPairingDbRow;
      return rowToSanitizedPairing(inserted);
    });
    this.markedSqliteOnly = true;
    return paired;
  }

  issueSessionToken(hostId: string, scopes: readonly string[], ttlSeconds: number): IssuedHostSessionToken {
    if (!ExecutionHostIdSchema.safeParse(hostId).success) {
      fail('INVALID_HOST_ID', `Invalid hostId: ${String(hostId)}`);
    }
    const normalizedScopes = [...new Set(
      (Array.isArray(scopes) ? scopes : [])
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim()),
    )];
    if (normalizedScopes.length === 0) {
      fail('INVALID_PAIRING_INPUT', 'Choose at least one permission for this connection.');
    }
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TOKEN_TTL_SECONDS) {
      fail('INVALID_PAIRING_INPUT', `Set the connection lifetime to a whole number of seconds between 1 and ${MAX_TOKEN_TTL_SECONDS}.`);
    }

    const nowDate = this.now();
    const issuedAt = nowDate.toISOString();
    const expiresAt = new Date(nowDate.getTime() + ttlSeconds * 1000).toISOString();
    const rawToken = `lht_${crypto.randomBytes(32).toString('hex')}`;
    const tokenHash = sha256Hex(rawToken);

    const fencingEpoch = this.db.transaction((raw) => {
      const row = raw.prepare(
        `SELECT hp.status AS pairing_status, hp.fencing_epoch, eh.status AS host_status
         FROM host_pairings hp
         JOIN execution_hosts eh ON eh.id = hp.host_id
         WHERE hp.host_id = ?`,
      ).get(hostId) as { pairing_status: HeadlessHostPairingStatus; fencing_epoch: number; host_status: string } | undefined;

      if (!row) {
        fail('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
      }
      if (row.pairing_status === 'revoked' || row.host_status === 'revoked') {
        fail('HOST_REVOKED', `The app can’t grant a connection to server ${hostId} because its access was revoked.`);
      }
      if (row.pairing_status !== 'paired') {
        fail('HOST_NOT_PAIRED', `Pair server ${hostId} before requesting a connection.`);
      }

      raw.prepare(
        `INSERT INTO host_session_tokens(token_hash, host_id, scopes_json, fencing_epoch, issued_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        tokenHash,
        hostId,
        JSON.stringify(normalizedScopes),
        row.fencing_epoch,
        issuedAt,
        expiresAt,
      );

      return Number(row.fencing_epoch);
    });

    return {
      token: rawToken,
      tokenHash,
      hostId,
      scopes: normalizedScopes,
      fencingEpoch,
      issuedAt,
      expiresAt,
    };
  }

  verifySessionToken(rawToken: string, requiredScope?: string): VerifiedHostSessionToken {
    if (typeof rawToken !== 'string' || rawToken.length < 16) {
      crypto.timingSafeEqual(ZERO_SHA256_BYTES, ZERO_SHA256_BYTES);
      fail('TOKEN_INVALID', 'Invalid headless host session token.');
    }

    const candidateHashHex = sha256Hex(rawToken);
    const candidateHashBuf = Buffer.from(candidateHashHex, 'hex');

    const row = this.db.rawDb.prepare(
      `SELECT t.token_hash, t.host_id, t.scopes_json, t.fencing_epoch AS token_fencing_epoch,
              t.issued_at, t.expires_at, t.revoked_at,
              hp.status AS pairing_status, hp.fencing_epoch AS current_fencing_epoch, hp.allowed_roots_json,
              eh.status AS host_status, eh.capabilities_json
       FROM host_session_tokens t
       JOIN host_pairings hp ON hp.host_id = t.host_id
       JOIN execution_hosts eh ON eh.id = t.host_id
       WHERE t.token_hash = ?`,
    ).get(candidateHashHex) as SessionTokenLookupRow | undefined;

    if (!row) {
      crypto.timingSafeEqual(candidateHashBuf, ZERO_SHA256_BYTES);
      fail('TOKEN_INVALID', 'Unknown headless host session token.');
    }

    const storedHashBuf = Buffer.from(row.token_hash, 'hex');
    if (storedHashBuf.length !== candidateHashBuf.length || !crypto.timingSafeEqual(storedHashBuf, candidateHashBuf)) {
      fail('TOKEN_INVALID', 'Headless host session token hash mismatch.');
    }

    if (row.revoked_at !== null) {
      fail('TOKEN_REVOKED', `Session token for host ${row.host_id} has been revoked.`);
    }
    if (row.pairing_status === 'revoked' || row.host_status === 'revoked') {
      fail('HOST_REVOKED', `Headless host ${row.host_id} has been revoked.`);
    }
    if (row.pairing_status !== 'paired') {
      fail('HOST_NOT_PAIRED', `Headless host ${row.host_id} is not paired.`);
    }

    const nowMs = this.now().getTime();
    if (Date.parse(row.expires_at) <= nowMs) {
      fail('TOKEN_EXPIRED', `Session token for host ${row.host_id} expired at ${row.expires_at}.`);
    }

    const tokenEpoch = Number(row.token_fencing_epoch);
    const currentEpoch = Number(row.current_fencing_epoch);
    if (tokenEpoch < currentEpoch || tokenEpoch !== currentEpoch) {
      fail('STALE_FENCING_EPOCH', `Session token fencing epoch (${tokenEpoch}) is stale for host ${row.host_id} (current ${currentEpoch}).`);
    }

    const scopes = parseJsonStringArray(row.scopes_json);
    if (requiredScope && !scopes.includes(requiredScope)) {
      fail('TOKEN_SCOPE_DENIED', `Session token for host ${row.host_id} lacks required scope "${requiredScope}".`);
    }

    const remotePlatform = parseRemotePlatformFromCapabilities(row.capabilities_json);

    return {
      hostId: row.host_id,
      scopes,
      fencingEpoch: currentEpoch,
      allowedRoots: parseJsonStringArray(row.allowed_roots_json),
      ...(remotePlatform ? { remotePlatform } : {}),
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
    };
  }

  revokeHost(hostId: string, reason: string): HeadlessHostPairingRecord {
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmedReason) {
      fail('INVALID_PAIRING_INPUT', 'Enter a reason for revoking access.');
    }
    const nowIso = this.now().toISOString();

    return this.db.transaction((raw) => {
      const existing = raw.prepare('SELECT host_id, fencing_epoch FROM host_pairings WHERE host_id = ?').get(hostId) as
        | { host_id: string; fencing_epoch: number }
        | undefined;
      if (!existing) {
        fail('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
      }

      const nextEpoch = Number(existing.fencing_epoch) + 1;
      raw.prepare(
        `UPDATE host_pairings
         SET status = 'revoked', revoked_at = ?, revocation_reason = ?, fencing_epoch = ?, updated_at = ?
         WHERE host_id = ?`,
      ).run(nowIso, trimmedReason, nextEpoch, nowIso, hostId);

      raw.prepare(
        `UPDATE execution_hosts
         SET status = 'revoked', updated_at = ?
         WHERE id = ?`,
      ).run(nowIso, hostId);

      raw.prepare(
        `UPDATE host_session_tokens
         SET revoked_at = ?
         WHERE host_id = ? AND revoked_at IS NULL`,
      ).run(nowIso, hostId);

      const updated = raw.prepare(
        `SELECT host_id, key_fingerprint, label, transport, allowed_roots_json, fencing_epoch,
                status, paired_at, revoked_at, revocation_reason, last_heartbeat_at, created_at, updated_at
         FROM host_pairings WHERE host_id = ?`,
      ).get(hostId) as unknown as HostPairingDbRow;
      return rowToSanitizedPairing(updated);
    });
  }

  bumpFencingEpoch(hostId: string): number {
    const nowIso = this.now().toISOString();
    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT fencing_epoch, status FROM host_pairings WHERE host_id = ?').get(hostId) as
        | { fencing_epoch: number; status: HeadlessHostPairingStatus }
        | undefined;
      if (!row) {
        fail('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
      }
      if (row.status === 'revoked') {
        fail('HOST_REVOKED', `Cannot bump fencing epoch on revoked host: ${hostId}`);
      }
      const nextEpoch = Number(row.fencing_epoch) + 1;
      raw.prepare('UPDATE host_pairings SET fencing_epoch = ?, updated_at = ? WHERE host_id = ?').run(nextEpoch, nowIso, hostId);
      return nextEpoch;
    });
  }

  recordHeartbeat(hostId: string, options: { readonly markOnline?: boolean } = {}): HeadlessHostPairingRecord {
    const nowIso = this.now().toISOString();
    return this.db.transaction((raw) => {
      const row = raw.prepare(
        `SELECT hp.status AS pairing_status, eh.status AS host_status
         FROM host_pairings hp
         JOIN execution_hosts eh ON eh.id = hp.host_id
         WHERE hp.host_id = ?`,
      ).get(hostId) as { pairing_status: HeadlessHostPairingStatus; host_status: string } | undefined;

      if (!row) {
        fail('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
      }
      if (row.pairing_status === 'revoked' || row.host_status === 'revoked') {
        fail('HOST_REVOKED', `Cannot record heartbeat for revoked host: ${hostId}`);
      }
      if (row.pairing_status !== 'paired') {
        fail('HOST_NOT_PAIRED', `Cannot record heartbeat for unpaired host: ${hostId}`);
      }

      raw.prepare('UPDATE host_pairings SET last_heartbeat_at = ?, updated_at = ? WHERE host_id = ?').run(nowIso, nowIso, hostId);
      if (options.markOnline !== false) {
        raw.prepare("UPDATE execution_hosts SET status = 'online', last_seen_at = ?, updated_at = ? WHERE id = ? AND status != 'revoked'").run(nowIso, nowIso, hostId);
      } else {
        raw.prepare('UPDATE execution_hosts SET last_seen_at = ?, updated_at = ? WHERE id = ?').run(nowIso, nowIso, hostId);
      }

      const updated = raw.prepare(
        `SELECT host_id, key_fingerprint, label, transport, allowed_roots_json, fencing_epoch,
                status, paired_at, revoked_at, revocation_reason, last_heartbeat_at, created_at, updated_at
         FROM host_pairings WHERE host_id = ?`,
      ).get(hostId) as unknown as HostPairingDbRow;
      return rowToSanitizedPairing(updated);
    });
  }

  markHostStatus(hostId: string, status: 'online' | 'offline' | 'degraded'): void {
    const nowIso = this.now().toISOString();
    this.db.transaction((raw) => {
      const existing = raw.prepare('SELECT status FROM host_pairings WHERE host_id = ?').get(hostId) as
        | { status: HeadlessHostPairingStatus }
        | undefined;
      if (!existing) {
        fail('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
      }
      if (existing.status === 'revoked') {
        fail('HOST_REVOKED', `Cannot update connectivity status of revoked host: ${hostId}`);
      }
      raw.prepare("UPDATE execution_hosts SET status = ?, updated_at = ? WHERE id = ? AND status != 'revoked'").run(status, nowIso, hostId);
    });
  }

  getHostPlatform(hostId: string): HeadlessRemotePlatform | undefined {
    const row = this.db.rawDb.prepare('SELECT capabilities_json FROM execution_hosts WHERE id = ?').get(hostId) as
      | { capabilities_json: string }
      | undefined;
    return row ? parseRemotePlatformFromCapabilities(row.capabilities_json) : undefined;
  }

  getHostEndpoint(hostId: string): string | undefined {
    const row = this.db.rawDb.prepare('SELECT endpoint FROM execution_hosts WHERE id = ?').get(hostId) as
      | { endpoint: string }
      | undefined;
    return row?.endpoint;
  }

  getHostPublicKeyPem(hostId: string): string | undefined {
    const row = this.db.rawDb.prepare('SELECT public_key_pem FROM host_pairings WHERE host_id = ?').get(hostId) as
      | { public_key_pem: string }
      | undefined;
    return row?.public_key_pem;
  }

  updateHostEndpoint(hostId: string, endpoint: string): void {
    const trimmed = typeof endpoint === 'string' ? endpoint.trim() : '';
    if (!trimmed) {
      fail('INVALID_PAIRING_INPUT', 'Enter the server address.');
    }
    const nowIso = this.now().toISOString();
    this.db.transaction((raw) => {
      const existing = raw.prepare('SELECT status FROM host_pairings WHERE host_id = ?').get(hostId) as
        | { status: HeadlessHostPairingStatus }
        | undefined;
      if (!existing) {
        fail('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
      }
      if (existing.status === 'revoked') {
        fail('HOST_REVOKED', `You can’t change the address of server ${hostId} because its access was revoked.`);
      }
      raw.prepare("UPDATE execution_hosts SET endpoint = ?, updated_at = ? WHERE id = ? AND status != 'revoked'").run(trimmed, nowIso, hostId);
    });
  }

  revokeSessionToken(tokenHash: string): void {
    if (typeof tokenHash !== 'string' || !tokenHash.trim()) return;
    const nowIso = this.now().toISOString();
    this.db.transaction((raw) => {
      raw.prepare('UPDATE host_session_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(nowIso, tokenHash.trim());
    });
  }

  getPairing(hostId: string): HeadlessHostPairingRecord | undefined {
    const row = this.db.rawDb.prepare(
      `SELECT host_id, key_fingerprint, label, transport, allowed_roots_json, fencing_epoch,
              status, paired_at, revoked_at, revocation_reason, last_heartbeat_at, created_at, updated_at
       FROM host_pairings WHERE host_id = ?`,
    ).get(hostId) as HostPairingDbRow | undefined;
    return row ? rowToSanitizedPairing(row) : undefined;
  }

  listPairings(): HeadlessHostPairingRecord[] {
    const rows = this.db.rawDb.prepare(
      `SELECT host_id, key_fingerprint, label, transport, allowed_roots_json, fencing_epoch,
              status, paired_at, revoked_at, revocation_reason, last_heartbeat_at, created_at, updated_at
       FROM host_pairings
       ORDER BY created_at ASC, host_id ASC`,
    ).all() as unknown as HostPairingDbRow[];
    return rows.map(rowToSanitizedPairing);
  }

  getStatusSummary(options: HeadlessHostStatusSummaryOptions = {}): HeadlessHostStatusSummary {
    const enabled = options.enabled ?? true;
    const nowIso = this.now().toISOString();

    const pairingRows = this.db.rawDb.prepare(
      `SELECT hp.host_id, hp.status AS pairing_status, eh.status AS host_status
       FROM host_pairings hp
       JOIN execution_hosts eh ON eh.id = hp.host_id`,
    ).all() as unknown as Array<{ host_id: string; pairing_status: HeadlessHostPairingStatus; host_status: string }>;

    let pairedCount = 0;
    let revokedCount = 0;
    let unreachableCount = 0;

    for (const row of pairingRows) {
      if (row.pairing_status === 'revoked' || row.host_status === 'revoked') {
        revokedCount += 1;
      } else if (row.pairing_status === 'paired') {
        pairedCount += 1;
        if (
          row.host_status === 'offline'
          || row.host_status === 'degraded'
          || options.unreachableHostIds?.has(row.host_id)
        ) {
          unreachableCount += 1;
        }
      }
    }

    const tokenCountRow = this.db.rawDb.prepare(
      `SELECT COUNT(*) AS cnt
       FROM host_session_tokens t
       JOIN host_pairings hp ON hp.host_id = t.host_id
       JOIN execution_hosts eh ON eh.id = t.host_id
       WHERE t.revoked_at IS NULL
         AND t.expires_at > ?
         AND hp.status = 'paired'
         AND eh.status != 'revoked'
         AND t.fencing_epoch = hp.fencing_epoch`,
    ).get(nowIso) as { cnt: number };

    return {
      enabled,
      active: enabled && pairedCount > 0,
      routing: enabled ? 'local-loopback-foundation' : 'off',
      pairedCount,
      revokedCount,
      unreachableCount,
      activeTokenCount: Number(tokenCountRow?.cnt ?? 0),
      remoteInfraDeployed: false,
      ...(options.fallbackReason ? { fallbackReason: options.fallbackReason } : {}),
    };
  }
}
