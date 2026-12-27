import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type {
  HeadlessHostArtifactTransferSpec,
  HeadlessHostCapabilities,
} from '../../shared/native-architecture-contracts.js';
import {
  assertAllowedBackend,
  type AllowedBackend,
} from '../../shared/runtime-contract-v2.js';
import {
  assertAllowedTaskEnv,
  assertNoAmbientSecretForwarding,
  assertPathWithinAllowedRoots,
  assertSafeRelativeArtifactPath,
  buildSanitizedHeadlessChildEnv,
  HeadlessHostAllowlistError,
  validateAllowedRoots,
  type AllowedRootsOptions,
  type MountForwardingSpec,
} from './allowlist.js';
import {
  captureTaskProcessIdentityAsync,
  terminateVerifiedTaskProcess,
  verifyTaskProcessIdentity,
  verifyTaskProcessIdentityAsync,
  type TaskProcessInspector,
  type TaskProcessVerificationState,
  type VerifiedTaskProcessIdentity,
} from './process-custody.js';
import type {
  HeadlessOperationEventType,
  HeadlessOperationJournalEvent,
  HeadlessOperationState,
} from './runner.js';
import {
  assertLoopbackBindHost,
  HEADLESS_HOST_RECOVERY_TOKEN_HEADER,
  type RemoteHostHealthResponse,
  type RemoteIdentityChallengeRequest,
  type RemoteIdentityChallengeResponse,
  type RemoteOperationTerminationEvidence,
  type RemotePairActivateRequest,
  type RemotePairActivateResponse,
  type RemotePairChallengeRequest,
  type RemotePullArtifactResponse,
  type RemoteQueryOperationResponse,
  type RemoteRevokeHostResponse,
  type RemoteRotateEpochRequest,
  type RemoteStopOperationResponse,
  type RemoteSubmitOperationPayload,
} from './transport.js';

export interface HeadlessHostDetailedCapabilities extends HeadlessHostCapabilities {
  readonly executionModes: readonly ('standin-artifact' | 'standin-sleep')[];
  readonly supportsRealProviderExecution: false;
  readonly supportsScopedStandInExecution: true;
}

export interface HeadlessHostLoopbackServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly allowedRoots: readonly string[];
  readonly pairingKey?: string;
  readonly allowlistOptions?: AllowedRootsOptions;
  readonly maxBodyBytes?: number;
  readonly maxArtifactBytes?: number;
  readonly maxOutputBytes?: number;
  /** Host-side admission cap on concurrent pending (`starting`) + running operations (Orion D-2; default 8). */
  readonly maxConcurrentOperations?: number;
  /** Host-side sliding-window admission cap on operations accepted per 60 seconds (Orion D-2; default 30). */
  readonly maxOperationsPerMinute?: number;
  /** Host-side cap on total operations accepted per paired session (Orion D-2; default 1000). */
  readonly maxTotalOperationsPerSession?: number;
  /** Optional directory for atomic write-ahead receipt ledger persistence (`--state-dir`). */
  readonly stateDir?: string;
  /** Optional grace period (ms) before escalating SIGTERM to SIGKILL on verified Stop. */
  readonly stopGraceMs?: number;
  /** Optional callback invoked when the one-time pairing key is burned (e.g., to remove an auto-generated key file). */
  readonly onPairingKeyBurned?: () => void;
  readonly processInspector?: TaskProcessInspector;
  readonly now?: () => Date;
}

export interface HeadlessHostServerReadyInfo {
  readonly ready: true;
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly endpoint: string;
  readonly protocolVersion: 1;
  readonly platform: 'win32' | 'darwin' | 'linux';
  readonly keyFingerprint: string;
  readonly bootId: string;
  readonly hostInstanceId: string;
  readonly fencingEpoch: number;
  readonly durableReceiptKnown: boolean;
  readonly allowedRoots: readonly string[];
  readonly processIdentity: VerifiedTaskProcessIdentity;
}

export interface HeadlessHostCloseResult {
  readonly closed: true;
  readonly operations: readonly RemoteOperationTerminationEvidence[];
  readonly allTerminated: boolean;
}

interface StoredRemoteArtifact {
  readonly spec: HeadlessHostArtifactTransferSpec;
  readonly bytes: Buffer;
}

interface EarlyChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: string;
}

interface RemoteHostOperation {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly provider: AllowedBackend;
  readonly worktreePath: string;
  readonly cwd: string;
  readonly fencingEpoch: number;
  readonly mutating: boolean;
  state: HeadlessOperationState;
  error?: string;
  readonly events: HeadlessOperationJournalEvent[];
  readonly artifacts: Map<string, StoredRemoteArtifact>;
  child?: ChildProcess;
  processIdentity?: VerifiedTaskProcessIdentity;
  identityCapturePromise?: Promise<void>;
  cancelRequested: boolean;
  cancelReason?: string;
  rehydratedUncertain?: boolean;
  stopInFlight?: Promise<RemoteStopOperationResponse>;
  earlyExit?: EarlyChildExit;
  finalizeArtifactExit?: (code: number | null) => void;
  outputBytes: number;
  outputTruncated: boolean;
}

interface HostReceiptLedgerEntry {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly provider: AllowedBackend;
  readonly worktreePath: string;
  readonly cwd: string;
  readonly fencingEpoch: number;
  readonly mutating: boolean;
  readonly state: HeadlessOperationState;
  readonly error?: string;
  readonly processIdentity?: VerifiedTaskProcessIdentity;
  readonly events: readonly HeadlessOperationJournalEvent[];
  readonly updatedAt: string;
}

interface HostReceiptLedgerDisk {
  readonly version: 1;
  readonly hostInstanceId: string;
  readonly pairedHostId?: string;
  readonly highestFencingEpoch: number;
  readonly operations: Record<string, HostReceiptLedgerEntry>;
  readonly updatedAt: string;
}

interface StandInPayload {
  readonly mode?: 'standin-artifact' | 'standin-sleep';
  readonly artifactRelativePath?: string;
  readonly artifactContent?: string;
  readonly artifactMediaType?: string;
  readonly durationMs?: number;
  readonly progressMessage?: string;
}

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_MAX_CONCURRENT_OPERATIONS = 8;
const DEFAULT_MAX_OPERATIONS_PER_MINUTE = 30;
const DEFAULT_MAX_TOTAL_OPERATIONS_PER_SESSION = 1000;
const DEFAULT_STOP_GRACE_MS = 1500;
const MAX_STANDIN_SLEEP_MS = 120_000;
const LEDGER_FILENAME = 'receipt-ledger.json';
const IDENTITY_KEY_FILENAME = 'host-identity.key.pem';

function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function normalizePlatform(platform: NodeJS.Platform = process.platform): 'win32' | 'darwin' | 'linux' {
  if (platform === 'win32' || platform === 'darwin') return platform;
  return 'linux';
}

function validatePositiveCap(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new Error(`${name} must be a positive integer; received ${String(value)}`);
  }
  return resolved;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', Buffer.byteLength(text, 'utf8'));
  res.end(text);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return await new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error(`Request body exceeded ${maxBytes} bytes.`), { status: 413, code: 'BODY_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('Request body must be valid JSON.'), { status: 400, code: 'INVALID_JSON' }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function parseStandInPayload(raw: unknown): StandInPayload {
  if (!raw || typeof raw !== 'object') return {};
  const rec = raw as Record<string, unknown>;
  return {
    ...(rec.mode === 'standin-artifact' || rec.mode === 'standin-sleep' ? { mode: rec.mode } : {}),
    ...(typeof rec.artifactRelativePath === 'string' ? { artifactRelativePath: rec.artifactRelativePath } : {}),
    ...(typeof rec.artifactContent === 'string' ? { artifactContent: rec.artifactContent } : {}),
    ...(typeof rec.artifactMediaType === 'string' ? { artifactMediaType: rec.artifactMediaType } : {}),
    ...(typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs) ? { durationMs: rec.durationMs } : {}),
    ...(typeof rec.progressMessage === 'string' ? { progressMessage: rec.progressMessage } : {}),
  };
}

/**
 * Standalone plain-Node loopback `lattice-host` server (Stage 8 / WP-6).
 * Strictly binds to `127.0.0.1`, enforces Ed25519 challenge-response pairing, SHA-256 session tokens,
 * narrowly scoped Stop/status recovery proofs, monotonic fencing epochs, synchronous operation slot
 * reservation, explicit host-side admission/resource caps (Orion D-2), root allowlisting, zero ambient
 * vault/secret forwarding, content-addressed SHA-256 artifacts, monotonic journal replay, verified
 * PID + creation time Stop (Amendment 10), optional atomic durable receipt ledger (`--state-dir`),
 * and immediate revocation. Zero Electron imports, zero SQLite dependency.
 */
export class HeadlessHostLoopbackServer {
  private readonly bindHost: '127.0.0.1';
  private readonly requestedPort: number;
  private readonly allowedRoots: readonly string[];
  private readonly allowlistOptions: AllowedRootsOptions | undefined;
  private readonly maxBodyBytes: number;
  private readonly maxArtifactBytes: number;
  private readonly maxOutputBytes: number;
  private readonly maxConcurrentOperations: number;
  private readonly maxOperationsPerMinute: number;
  private readonly maxTotalOperationsPerSession: number;
  private readonly stopGraceMs: number;
  private readonly stateDir: string | undefined;
  private readonly onPairingKeyBurned: (() => void) | undefined;
  private readonly processInspector: TaskProcessInspector | undefined;
  private readonly now: () => Date;

  private readonly publicKeyPem: string;
  private readonly privateKey: crypto.KeyObject;
  readonly keyFingerprint: string;
  readonly bootId: string;
  readonly hostInstanceId: string;
  private hostProcessIdentity: VerifiedTaskProcessIdentity;

  private pairingKeyHash: string | undefined;
  private pairingKeyBurned = false;
  private pendingHostId: string | undefined;
  private pairedHostId: string | undefined;
  private ledgerPairedHostId: string | undefined;
  private ledgerInitialized = false;
  private effectiveAllowedRoots: readonly string[];
  private sessionTokenHash: string | undefined;
  private sessionTokenExpiresAtMs: number | undefined;
  private recoveryTokenHash: string | undefined;
  private currentFencingEpoch = 0;
  private revoked = false;
  private closing = false;

  private readonly operations = new Map<string, RemoteHostOperation>();
  private readonly submissionTimestampsMs: number[] = [];
  private totalSessionOperations = 0;
  private server: http.Server | undefined;
  private boundPort = 0;

  constructor(options: HeadlessHostLoopbackServerOptions) {
    this.bindHost = assertLoopbackBindHost(options.host ?? '127.0.0.1');
    const port = options.port ?? 0;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid loopback port: ${String(options.port)}`);
    }
    this.requestedPort = port;
    this.allowlistOptions = options.allowlistOptions;
    this.allowedRoots = validateAllowedRoots(options.allowedRoots, this.allowlistOptions);
    this.effectiveAllowedRoots = [...this.allowedRoots];
    this.maxBodyBytes = validatePositiveCap(options.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, 'maxBodyBytes');
    this.maxArtifactBytes = validatePositiveCap(options.maxArtifactBytes, DEFAULT_MAX_ARTIFACT_BYTES, 'maxArtifactBytes');
    this.maxOutputBytes = validatePositiveCap(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 'maxOutputBytes');
    this.maxConcurrentOperations = validatePositiveCap(options.maxConcurrentOperations, DEFAULT_MAX_CONCURRENT_OPERATIONS, 'maxConcurrentOperations');
    this.maxOperationsPerMinute = validatePositiveCap(options.maxOperationsPerMinute, DEFAULT_MAX_OPERATIONS_PER_MINUTE, 'maxOperationsPerMinute');
    this.maxTotalOperationsPerSession = validatePositiveCap(options.maxTotalOperationsPerSession, DEFAULT_MAX_TOTAL_OPERATIONS_PER_SESSION, 'maxTotalOperationsPerSession');
    this.stopGraceMs = validatePositiveCap(options.stopGraceMs, DEFAULT_STOP_GRACE_MS, 'stopGraceMs');
    this.stateDir = typeof options.stateDir === 'string' && options.stateDir.trim()
      ? path.resolve(options.stateDir.trim())
      : undefined;
    this.onPairingKeyBurned = options.onPairingKeyBurned;
    this.processInspector = options.processInspector;
    this.now = options.now ?? (() => new Date());

    this.bootId = `boot_${crypto.randomBytes(12).toString('hex')}`;

    const keyPair = this.loadOrCreateIdentityKeySync();
    this.privateKey = keyPair.privateKey;
    this.publicKeyPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const spkiDer = keyPair.publicKey.export({ type: 'spki', format: 'der' });
    this.keyFingerprint = sha256Hex(Buffer.isBuffer(spkiDer) ? spkiDer : Buffer.from(spkiDer));

    const rawPairingKey = typeof options.pairingKey === 'string' && options.pairingKey.trim()
      ? options.pairingKey.trim()
      : `lhp_${crypto.randomBytes(24).toString('hex')}`;
    this.pairingKeyHash = sha256Hex(rawPairingKey);
    // Deferred to async start() so constructor never blocks synchronously on OS process inspection.
    this.hostProcessIdentity = { pid: process.pid, creationTime: '', executable: process.execPath, verified: false };

    this.hostInstanceId = this.loadReceiptLedgerSync();
  }

  private identityKeyPath(): string | undefined {
    return this.stateDir ? path.join(this.stateDir, IDENTITY_KEY_FILENAME) : undefined;
  }

  private loadOrCreateIdentityKeySync(): { readonly privateKey: crypto.KeyObject; readonly publicKey: crypto.KeyObject } {
    const keyFile = this.identityKeyPath();
    if (keyFile && this.stateDir) {
      fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
      if (fs.existsSync(keyFile)) {
        const pem = fs.readFileSync(keyFile, 'utf8');
        const privateKey = crypto.createPrivateKey(pem);
        if (privateKey.asymmetricKeyType !== 'ed25519') {
          throw new Error(`Expected Ed25519 host identity key in ${keyFile}; found ${String(privateKey.asymmetricKeyType)}.`);
        }
        return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
      }
      const keyPair = crypto.generateKeyPairSync('ed25519');
      const pkcs8Pem = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const tmp = `${keyFile}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
      fs.writeFileSync(tmp, pkcs8Pem, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, keyFile);
      return keyPair;
    }
    return crypto.generateKeyPairSync('ed25519');
  }

  private ledgerPath(): string | undefined {
    return this.stateDir ? path.join(this.stateDir, LEDGER_FILENAME) : undefined;
  }

  private loadReceiptLedgerSync(): string {
    const file = this.ledgerPath();
    if (!file) {
      return `inst_${crypto.randomBytes(8).toString('hex')}`;
    }
    fs.mkdirSync(this.stateDir!, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(file)) {
      const freshInstanceId = `inst_${crypto.randomBytes(8).toString('hex')}`;
      this.ledgerInitialized = true;
      return freshInstanceId;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<HostReceiptLedgerDisk>;
      if (raw.version === 1 && typeof raw.hostInstanceId === 'string' && raw.hostInstanceId.trim()) {
        this.ledgerInitialized = true;
        if (typeof raw.pairedHostId === 'string' && raw.pairedHostId.trim()) {
          this.ledgerPairedHostId = raw.pairedHostId.trim();
        }
        if (raw.operations && typeof raw.operations === 'object') {
          for (const entry of Object.values(raw.operations)) {
            if (!entry || typeof entry.operationId !== 'string') continue;
            // Operations that were in-flight across a host restart are marked conservatively until verified.
            const wasActiveAtCrash = entry.state === 'starting' || entry.state === 'accepted' || entry.state === 'running';
            const recoveredState: HeadlessOperationState = wasActiveAtCrash
              ? 'termination_uncertain'
              : entry.state;
            const rehydratedUncertain = wasActiveAtCrash || entry.state === 'termination_uncertain';
            const op: RemoteHostOperation = {
              operationId: entry.operationId,
              orderingScope: entry.orderingScope,
              provider: entry.provider,
              worktreePath: entry.worktreePath,
              cwd: entry.cwd,
              fencingEpoch: entry.fencingEpoch,
              mutating: entry.mutating,
              state: recoveredState,
              ...(entry.error
                ? { error: entry.error }
                : recoveredState === 'termination_uncertain'
                  ? { error: 'Host restarted while operation was active; termination/custody requires verification.' }
                  : {}),
              events: Array.isArray(entry.events) ? entry.events.map((e) => ({ ...e })) : [],
              artifacts: new Map(),
              ...(entry.processIdentity ? { processIdentity: { ...entry.processIdentity } } : {}),
              cancelRequested: false,
              ...(rehydratedUncertain ? { rehydratedUncertain: true } : {}),
              outputBytes: 0,
              outputTruncated: false,
            };
            this.operations.set(op.operationId, op);
          }
        }
        return raw.hostInstanceId.trim();
      }
    } catch {
      // Corrupt ledger cannot be trusted as durable receipt proof.
      this.ledgerInitialized = false;
    }
    return `inst_${crypto.randomBytes(8).toString('hex')}`;
  }

  private persistReceiptLedgerSync(): void {
    const file = this.ledgerPath();
    if (!file || !this.stateDir) return;
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const nowIso = this.now().toISOString();
    const operations: Record<string, HostReceiptLedgerEntry> = {};
    for (const [id, op] of this.operations) {
      operations[id] = {
        operationId: op.operationId,
        orderingScope: op.orderingScope,
        provider: op.provider,
        worktreePath: op.worktreePath,
        cwd: op.cwd,
        fencingEpoch: op.fencingEpoch,
        mutating: op.mutating,
        state: op.state,
        ...(op.error ? { error: op.error } : {}),
        ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
        events: op.events.map((e) => ({ ...e })),
        updatedAt: nowIso,
      };
    }
    const payload: HostReceiptLedgerDisk = {
      version: 1,
      hostInstanceId: this.hostInstanceId,
      ...(this.pairedHostId ? { pairedHostId: this.pairedHostId } : this.ledgerPairedHostId ? { pairedHostId: this.ledgerPairedHostId } : {}),
      highestFencingEpoch: this.currentFencingEpoch,
      operations,
      updatedAt: nowIso,
    };
    const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    if (this.pairedHostId) {
      this.ledgerPairedHostId = this.pairedHostId;
    }
    this.ledgerInitialized = true;
  }

  private isDurableReceiptKnown(): boolean {
    return Boolean(
      this.stateDir
      && this.ledgerInitialized
      && this.pairedHostId
      && this.ledgerPairedHostId === this.pairedHostId,
    );
  }

  private burnPairingKey(): void {
    this.pairingKeyHash = undefined;
    if (!this.pairingKeyBurned) {
      this.pairingKeyBurned = true;
      try {
        this.onPairingKeyBurned?.();
      } catch {
        // Best-effort cleanup of auto-generated pairing key file.
      }
    }
  }

  getHostProcessIdentity(): VerifiedTaskProcessIdentity {
    return { ...this.hostProcessIdentity };
  }

  inspectOperationProcess(operationId: string): TaskProcessVerificationState | undefined {
    const op = this.operations.get(operationId);
    if (!op?.processIdentity) return undefined;
    return verifyTaskProcessIdentity(op.processIdentity, this.processInspector);
  }

  getCapabilities(): HeadlessHostDetailedCapabilities {
    return {
      protocolVersion: 1,
      platform: normalizePlatform(),
      // Truthful: standalone lattice-host executes scoped stand-in tasks only, NOT real provider CLIs.
      providers: [],
      executionModes: ['standin-artifact', 'standin-sleep'],
      supportsRealProviderExecution: false,
      supportsScopedStandInExecution: true,
      supportsWorktrees: true,
      supportsJobCustody: true,
      allowedRoots: [...this.effectiveAllowedRoots],
    };
  }

  private isAllowedHostHeader(hostHeader: string | undefined): boolean {
    if (!hostHeader || this.boundPort <= 0) return false;
    const h = hostHeader.trim().toLowerCase();
    // Accept strictly loopback Host headers (including forwarded local SSH tunnel ports on 127.0.0.1/localhost/[::1])
    // while continuing to block DNS rebinding from any non-loopback origin.
    const match = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(h);
    if (!match) return false;
    const port = Number(match[1]);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  }

  private verifyPairingKey(rawKey: unknown): boolean {
    if (this.revoked || this.closing || !this.pairingKeyHash || typeof rawKey !== 'string' || !rawKey.trim()) {
      return false;
    }
    return timingSafeHexEqual(sha256Hex(rawKey.trim()), this.pairingKeyHash);
  }

  private readRecoveryTokenHeader(req: http.IncomingMessage): string | undefined {
    const raw = req.headers[HEADLESS_HOST_RECOVERY_TOKEN_HEADER];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (Array.isArray(raw) && typeof raw[0] === 'string' && raw[0].trim()) return raw[0].trim();
    return undefined;
  }

  private verifyRecoveryProof(req: http.IncomingMessage): { ok: true } | { ok: false; status: number; code: string; error: string } {
    if (!this.pairedHostId || !this.recoveryTokenHash) {
      return { ok: false, status: 403, code: 'RECOVERY_TOKEN_INVALID', error: 'No recovery proof is configured for this host.' };
    }
    const token = this.readRecoveryTokenHeader(req);
    if (!token || !timingSafeHexEqual(sha256Hex(token), this.recoveryTokenHash)) {
      return { ok: false, status: 403, code: 'RECOVERY_TOKEN_INVALID', error: 'Invalid headless host recovery proof.' };
    }
    return { ok: true };
  }

  private verifyBearerToken(req: http.IncomingMessage): { ok: true } | { ok: false; status: number; code: string; error: string } {
    // Refuse any attempt to use a recovery proof token as execution authority!
    const recoveryHeader = this.readRecoveryTokenHeader(req);
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      const candidate = auth.slice('Bearer '.length).trim();
      if (candidate && this.recoveryTokenHash && timingSafeHexEqual(sha256Hex(candidate), this.recoveryTokenHash)) {
        return {
          ok: false,
          status: 403,
          code: 'RECOVERY_SCOPE_DENIED',
          error: 'Recovery proof is strictly limited to operation status and Stop recovery; execution authority is denied.',
        };
      }
    } else if (recoveryHeader) {
      return {
        ok: false,
        status: 403,
        code: 'RECOVERY_SCOPE_DENIED',
        error: 'Recovery proof is strictly limited to operation status and Stop recovery; execution authority is denied.',
      };
    }

    if (this.revoked) {
      return { ok: false, status: 403, code: 'HOST_REVOKED', error: 'Headless host pairing has been revoked.' };
    }
    if (!this.pairedHostId || !this.sessionTokenHash) {
      return { ok: false, status: 403, code: 'HOST_NOT_PAIRED', error: 'Headless host is not paired.' };
    }
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
      return { ok: false, status: 401, code: 'TOKEN_INVALID', error: 'Missing Bearer session token.' };
    }
    const token = auth.slice('Bearer '.length).trim();
    if (!token || !timingSafeHexEqual(sha256Hex(token), this.sessionTokenHash)) {
      return { ok: false, status: 403, code: 'TOKEN_INVALID', error: 'Invalid headless host session token.' };
    }
    if (this.sessionTokenExpiresAtMs !== undefined && this.now().getTime() >= this.sessionTokenExpiresAtMs) {
      return { ok: false, status: 403, code: 'TOKEN_EXPIRED', error: 'Headless host session token has expired.' };
    }
    return { ok: true };
  }

  private verifyRecoveryOrBearer(req: http.IncomingMessage): { ok: true; mode: 'bearer' | 'recovery' } | { ok: false; status: number; code: string; error: string } {
    if (this.readRecoveryTokenHeader(req)) {
      const rec = this.verifyRecoveryProof(req);
      return rec.ok ? { ok: true, mode: 'recovery' } : rec;
    }
    const bearer = this.verifyBearerToken(req);
    return bearer.ok ? { ok: true, mode: 'bearer' } : bearer;
  }

  private appendEvent(op: RemoteHostOperation, type: HeadlessOperationEventType, payload?: unknown): HeadlessOperationJournalEvent {
    const seq = (op.events.at(-1)?.seq ?? 0) + 1;
    const evt: HeadlessOperationJournalEvent = {
      operationId: op.operationId,
      seq,
      at: this.now().toISOString(),
      type,
      ...(payload !== undefined ? { payload } : {}),
    };
    op.events.push(evt);
    return evt;
  }

  private countActiveOperations(): number {
    let count = 0;
    for (const op of this.operations.values()) {
      if (op.state === 'starting' || op.state === 'accepted' || op.state === 'running') {
        count += 1;
      }
    }
    return count;
  }

  private pruneRateWindow(nowMs: number): void {
    const cutoff = nowMs - 60_000;
    while (this.submissionTimestampsMs.length > 0 && this.submissionTimestampsMs[0]! <= cutoff) {
      this.submissionTimestampsMs.shift();
    }
  }

  private appendCappedOutput(op: RemoteHostOperation, chunk: Buffer): string {
    const remaining = this.maxOutputBytes - op.outputBytes;
    if (remaining <= 0) {
      op.outputTruncated = true;
      return '';
    }
    if (chunk.byteLength > remaining) {
      op.outputBytes += remaining;
      op.outputTruncated = true;
      return chunk.subarray(0, remaining).toString('utf8');
    }
    op.outputBytes += chunk.byteLength;
    return chunk.toString('utf8');
  }

  private prepareStandInPayload(
    opWorktreePath: string,
    opId: string,
    rawPayload: unknown,
  ): {
    readonly spec: StandInPayload;
    readonly relPath?: string;
    readonly content?: string;
    readonly mediaType?: string;
    readonly outFile?: string;
  } {
    const spec = parseStandInPayload(rawPayload);
    if (spec.mode === 'standin-sleep') {
      return { spec };
    }
    const relPath = assertSafeRelativeArtifactPath(spec.artifactRelativePath ?? 'outputs/standin-artifact.txt', this.allowlistOptions);
    const content = spec.artifactContent ?? `standin-output:${opId}`;
    if (Buffer.byteLength(content, 'utf8') > this.maxArtifactBytes) {
      throw Object.assign(
        new Error(`Artifact content exceeds maxArtifactBytes (${this.maxArtifactBytes}).`),
        { status: 413, code: 'ARTIFACT_TOO_LARGE' },
      );
    }
    const mediaType = (spec.artifactMediaType ?? 'text/plain; charset=utf-8').trim();
    const outFile = assertPathWithinAllowedRoots(
      path.join(opWorktreePath, ...relPath.split('/')),
      this.effectiveAllowedRoots,
      this.allowlistOptions,
    );
    return { spec, relPath, content, mediaType, outFile };
  }

  private applySleepExit(op: RemoteHostOperation, code: number | null, signal: NodeJS.Signals | null): void {
    if (op.state !== 'running' && op.state !== 'starting') return;
    if (op.cancelRequested) return;
    if (code === 0) {
      op.state = 'completed';
      this.appendEvent(op, 'completed', { exitCode: 0, ...(op.outputTruncated ? { outputTruncated: true } : {}) });
    } else {
      op.state = signal ? 'stopped' : 'failed';
      op.error = `Stand-in task exited with code=${String(code)} signal=${String(signal)}`;
      this.appendEvent(op, signal ? 'stopped' : 'failed', { exitCode: code, signal });
    }
    this.persistReceiptLedgerSync();
  }

  private async startStandInTask(
    op: RemoteHostOperation,
    prepared: ReturnType<HeadlessHostLoopbackServer['prepareStandInPayload']>,
    safeEnv?: Readonly<Record<string, string | undefined>>,
  ): Promise<void> {
    const childEnv = buildSanitizedHeadlessChildEnv(safeEnv, process.env, this.allowlistOptions);

    if (prepared.spec.mode === 'standin-sleep') {
      const durationMs = Math.max(50, Math.min(MAX_STANDIN_SLEEP_MS, Math.floor(prepared.spec.durationMs ?? 500)));
      const progressMsg = prepared.spec.progressMessage ?? 'standin-progress';
      const script = [
        'const ms = Number(process.argv[1] || 500);',
        'const msg = process.argv[2] || "standin-progress";',
        'const mid = Math.max(20, Math.floor(ms / 3));',
        'setTimeout(() => { process.stdout.write(msg + "\\n"); }, mid);',
        'setTimeout(() => { process.stdout.write("standin-done\\n"); process.exit(0); }, ms);',
      ].join(' ');

      const child = spawn(process.execPath, ['-e', script, String(durationMs), progressMsg], {
        cwd: op.cwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      op.child = child;

      child.stdout?.on('data', (chunk: Buffer) => {
        if (op.state !== 'running' && op.state !== 'starting') return;
        const text = this.appendCappedOutput(op, chunk).trim();
        if (text) {
          this.appendEvent(op, 'progress', { message: text });
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (op.state !== 'running' && op.state !== 'starting') return;
        const text = this.appendCappedOutput(op, chunk).trim();
        if (text) {
          this.appendEvent(op, 'stderr', { chunk: text });
        }
      });

      child.once('exit', (code, signal) => {
        if (op.state === 'starting') {
          op.earlyExit = { code, signal };
          return;
        }
        this.applySleepExit(op, code, signal);
      });
      child.once('error', (err) => {
        if (op.state === 'starting') {
          op.earlyExit = { code: null, signal: null, error: err.message };
          return;
        }
        if (op.state !== 'running') return;
        op.state = 'failed';
        op.error = err.message;
        this.appendEvent(op, 'failed', { error: err.message });
        this.persistReceiptLedgerSync();
      });

      if (typeof child.pid === 'number') {
        const pid = child.pid;
        op.identityCapturePromise = captureTaskProcessIdentityAsync(pid, this.processInspector, process.execPath)
          .then((identity) => {
            op.processIdentity = identity;
          })
          .catch(() => {
            op.processIdentity = { pid, creationTime: '', executable: process.execPath, verified: false };
          });
        await op.identityCapturePromise;
      }
      return;
    }

    // Default: standin-artifact mode (worktree-scoped file write via real child Node process + SHA-256 artifact staging)
    const relPath = prepared.relPath!;
    const content = prepared.content!;
    const mediaType = prepared.mediaType!;
    const outFile = prepared.outFile!;

    const script = [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const out = process.argv[1];',
      'const content = process.argv[2];',
      'fs.mkdirSync(path.dirname(out), { recursive: true });',
      'fs.writeFileSync(out, content, "utf8");',
      'process.stdout.write("artifact-written\\n");',
    ].join(' ');

    const child = spawn(process.execPath, ['-e', script, outFile, content], {
      cwd: op.cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    op.child = child;

    let stdoutAcc = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutAcc += this.appendCappedOutput(op, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      this.appendCappedOutput(op, chunk);
    });

    const finalizeArtifactExit = (code: number | null): void => {
      if (op.state !== 'running' && op.state !== 'starting') return;
      if (op.cancelRequested) return;
      if (code !== 0) {
        op.state = 'failed';
        op.error = `Stand-in artifact task exited with code ${String(code)}`;
        this.appendEvent(op, 'failed', { exitCode: code });
        this.persistReceiptLedgerSync();
        return;
      }
      try {
        // Re-verify artifact path AFTER child exits (defends against TOCTOU symlink/junction exfiltration).
        const stat = fs.lstatSync(outFile);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new HeadlessHostAllowlistError('SYMLINK_ESCAPE', `Refusing non-regular or symlinked artifact file: ${relPath}`);
        }
        const verifiedOutFile = assertPathWithinAllowedRoots(outFile, this.effectiveAllowedRoots, this.allowlistOptions);
        const bytes = fs.readFileSync(verifiedOutFile);
        if (bytes.byteLength > this.maxArtifactBytes) {
          throw new Error(`Artifact exceeds maxArtifactBytes (${this.maxArtifactBytes}).`);
        }
        const sha256 = sha256Hex(bytes);
        const artifactId = `sha256:${sha256}`;
        const artifactSpec: HeadlessHostArtifactTransferSpec = {
          artifactId,
          relativePath: relPath,
          sha256,
          sizeBytes: bytes.byteLength,
          mediaType,
        };
        op.artifacts.set(artifactId, { spec: artifactSpec, bytes });
        if (stdoutAcc.trim()) {
          this.appendEvent(op, 'stdout', { chunk: stdoutAcc.trim(), ...(op.outputTruncated ? { outputTruncated: true } : {}) });
        }
        op.state = 'completed';
        this.appendEvent(op, 'completed', { exitCode: 0, artifactIds: [artifactId] });
      } catch (err) {
        op.state = 'failed';
        op.error = err instanceof Error ? err.message : String(err);
        this.appendEvent(op, 'failed', { error: op.error });
      }
      this.persistReceiptLedgerSync();
    };
    op.finalizeArtifactExit = finalizeArtifactExit;

    child.once('exit', (code, signal) => {
      if (op.state === 'starting') {
        op.earlyExit = { code, signal };
        return;
      }
      finalizeArtifactExit(code);
    });

    child.once('error', (err) => {
      if (op.state === 'starting') {
        op.earlyExit = { code: null, signal: null, error: err.message };
        return;
      }
      if (op.state !== 'running') return;
      op.state = 'failed';
      op.error = err.message;
      this.appendEvent(op, 'failed', { error: err.message });
      this.persistReceiptLedgerSync();
    });

    if (typeof child.pid === 'number') {
      const pid = child.pid;
      op.identityCapturePromise = captureTaskProcessIdentityAsync(pid, this.processInspector, process.execPath)
        .then((identity) => {
          op.processIdentity = identity;
        })
        .catch(() => {
          op.processIdentity = { pid, creationTime: '', executable: process.execPath, verified: false };
        });
      await op.identityCapturePromise;
    }
  }

  private async stopOperationInternal(op: RemoteHostOperation, reason: string): Promise<RemoteStopOperationResponse> {
    op.cancelRequested = true;
    op.cancelReason = op.cancelReason ?? reason;

    if (op.stopInFlight) {
      return await op.stopInFlight;
    }

    const run = (async (): Promise<RemoteStopOperationResponse> => {
      if (op.identityCapturePromise) {
        await op.identityCapturePromise.catch(() => undefined);
      }

      if (op.state === 'completed' || op.state === 'failed' || op.state === 'stopped') {
        const effectiveHostId = this.pairedHostId ?? this.ledgerPairedHostId;
        return {
          operationId: op.operationId,
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          hostInstanceId: this.hostInstanceId,
          bootId: this.bootId,
          fencingEpoch: this.currentFencingEpoch,
          status: op.state === 'stopped' ? 'stopped' : op.state,
          stopped: op.state === 'stopped',
          verified: true,
          identityVerified: true,
          reason: `already_${op.state}`,
          state: op.state,
          events: op.events.map((e) => ({ ...e })),
          ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
        };
      }

      let identityVerified = false;
      let stopReason = 'missing_process_identity_after_restart';
      let terminated = false;

      if (!op.child) {
        if (op.processIdentity) {
          if (!op.processIdentity.verified || !op.processIdentity.creationTime) {
            terminated = false;
            identityVerified = false;
            stopReason = op.rehydratedUncertain ? 'missing_process_identity_after_restart' : 'unverifiable_identity';
          } else {
            const verification = await verifyTaskProcessIdentityAsync(op.processIdentity, this.processInspector);
            if (verification === 'exited') {
              terminated = true;
              identityVerified = true;
              stopReason = 'already_exited';
            } else if (verification === 'alive_verified') {
              const outcome = await terminateVerifiedTaskProcess(op.processIdentity, {
                inspector: this.processInspector,
                graceMs: this.stopGraceMs,
              });
              terminated = outcome.terminated;
              identityVerified = outcome.identityVerified;
              stopReason = outcome.reason;
            } else if (verification === 'pid_reused') {
              // NEVER signal a mismatched/reused PID!
              terminated = false;
              identityVerified = false;
              stopReason = 'pid_reused';
            } else {
              terminated = false;
              identityVerified = false;
              stopReason = 'unverifiable_identity';
            }
          }
        } else if (
          op.rehydratedUncertain
          || op.state === 'starting'
          || op.state === 'accepted'
          || op.state === 'running'
          || op.state === 'termination_uncertain'
        ) {
          // NEVER falsely certify a lost/unverified child as stopped when processIdentity was never captured!
          terminated = false;
          identityVerified = false;
          stopReason = 'missing_process_identity_after_restart';
        } else {
          terminated = false;
          identityVerified = false;
          stopReason = 'missing_process_identity_after_restart';
        }
      } else if (op.processIdentity) {
        const outcome = await terminateVerifiedTaskProcess(op.processIdentity, {
          inspector: this.processInspector,
          graceMs: this.stopGraceMs,
        });
        terminated = outcome.terminated;
        identityVerified = outcome.identityVerified;
        stopReason = outcome.reason;
      } else if (op.child.exitCode === null) {
        // NEVER kill an unverifiable live PID!
        terminated = false;
        identityVerified = false;
        stopReason = 'unverifiable_identity';
      } else {
        terminated = true;
        identityVerified = true;
        stopReason = 'already_exited';
      }

      if (terminated) {
        op.state = 'stopped';
        op.error = reason;
        this.appendEvent(op, 'stopped', { reason, stopReason, verified: identityVerified });
      } else {
        op.state = 'termination_uncertain';
        op.error = `Termination uncertain (${stopReason}): ${reason}`;
        this.appendEvent(op, 'termination_uncertain', { reason, stopReason, verified: identityVerified });
      }
      this.persistReceiptLedgerSync();

      const effectiveHostId = this.pairedHostId ?? this.ledgerPairedHostId;
      return {
        operationId: op.operationId,
        ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
        hostInstanceId: this.hostInstanceId,
        bootId: this.bootId,
        fencingEpoch: this.currentFencingEpoch,
        status: terminated ? 'stopped' : 'termination_uncertain',
        stopped: terminated,
        verified: identityVerified,
        identityVerified,
        reason: stopReason,
        state: op.state,
        events: op.events.map((e) => ({ ...e })),
        ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
      };
    })();

    op.stopInFlight = run;
    try {
      return await run;
    } finally {
      if (op.stopInFlight === run) {
        op.stopInFlight = undefined;
      }
    }
  }

  private async stopAllActiveOperations(reason: string): Promise<RemoteOperationTerminationEvidence[]> {
    const targets = [...this.operations.values()].filter(
      (op) => op.state === 'starting' || op.state === 'accepted' || op.state === 'running' || op.state === 'termination_uncertain',
    );
    const results = await Promise.all(
      targets.map(async (op): Promise<RemoteOperationTerminationEvidence> => {
        try {
          const outcome = await this.stopOperationInternal(op, reason);
          const confirmed = outcome.stopped && outcome.identityVerified;
          return {
            operationId: op.operationId,
            terminationStatus: confirmed ? 'confirmed_stopped' : 'termination_uncertain',
            verified: outcome.identityVerified,
            reason: outcome.reason,
            ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
          };
        } catch (err) {
          op.state = 'termination_uncertain';
          const msg = err instanceof Error ? err.message : String(err);
          op.error = `Termination failed: ${msg}`;
          this.persistReceiptLedgerSync();
          return {
            operationId: op.operationId,
            terminationStatus: 'termination_uncertain',
            verified: false,
            reason: msg,
            ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
          };
        }
      }),
    );
    return results;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.isAllowedHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: 'Host header not allowed on loopback lattice-host.', code: 'HOST_NOT_ALLOWED' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = new URL(req.url ?? '/', `http://127.0.0.1:${this.boundPort}`);
    const pathname = parsedUrl.pathname;

    if (method === 'GET' && pathname === '/v1/health') {
      const health: RemoteHostHealthResponse = {
        ok: !this.revoked && !this.closing,
        protocolVersion: 1,
        paired: Boolean(this.pairedHostId) && !this.revoked,
        revoked: this.revoked,
        closing: this.closing,
        platform: normalizePlatform(),
        ...(this.pairedHostId ? { hostId: this.pairedHostId } : {}),
        bootId: this.bootId,
        hostInstanceId: this.hostInstanceId,
        fencingEpoch: this.currentFencingEpoch,
        durableReceiptKnown: this.isDurableReceiptKnown(),
        processIdentity: { ...this.hostProcessIdentity },
      };
      sendJson(res, 200, health);
      return;
    }

    if (method === 'GET' && pathname === '/v1/capabilities') {
      sendJson(res, 200, this.getCapabilities());
      return;
    }

    // Unauthenticated Ed25519 host identity challenge for loopback endpoint rebinding (C3R-1):
    // receives ZERO credentials and proves possession of the paired Ed25519 private key.
    if (method === 'POST' && pathname === '/v1/identity/challenge') {
      if (this.closing) {
        sendJson(res, 503, { error: 'Headless host is shutting down.', code: 'HOST_CLOSING' });
        return;
      }
      if (this.revoked) {
        sendJson(res, 403, { error: 'Headless host has been revoked.', code: 'HOST_REVOKED' });
        return;
      }
      const raw = (await readJsonBody(req, this.maxBodyBytes)) as Partial<RemoteIdentityChallengeRequest>;
      const requestedHostId = typeof raw.hostId === 'string' ? raw.hostId.trim() : '';
      const nonce = typeof raw.nonce === 'string' ? raw.nonce.trim() : '';
      if (!requestedHostId || nonce.length < 16 || nonce.length > 256) {
        sendJson(res, 400, { error: 'Missing or invalid hostId or nonce for identity challenge.', code: 'INVALID_PAIRING_INPUT' });
        return;
      }
      const knownHostId = this.pairedHostId ?? this.ledgerPairedHostId;
      if (!knownHostId) {
        sendJson(res, 403, { error: 'Headless host has no paired identity.', code: 'HOST_NOT_PAIRED' });
        return;
      }
      if (knownHostId !== requestedHostId) {
        sendJson(res, 403, { error: `Host identity mismatch: expected ${knownHostId}, received ${requestedHostId}.`, code: 'HOST_IDENTITY_MISMATCH' });
        return;
      }
      const payload = `lattice-aspect-host-rebind-v1:${knownHostId}:${nonce}:${this.hostInstanceId}:${this.bootId}`;
      const signatureBase64 = crypto.sign(null, Buffer.from(payload, 'utf8'), this.privateKey).toString('base64');
      const challengeResponse: RemoteIdentityChallengeResponse = {
        hostId: knownHostId,
        hostInstanceId: this.hostInstanceId,
        bootId: this.bootId,
        fencingEpoch: this.currentFencingEpoch,
        publicKeyPem: this.publicKeyPem,
        signatureBase64,
      };
      sendJson(res, 200, challengeResponse);
      return;
    }

    if (method === 'POST' && pathname === '/v1/pair/challenge') {
      if (this.closing) {
        sendJson(res, 503, { error: 'Headless host is shutting down.', code: 'HOST_CLOSING' });
        return;
      }
      if (this.revoked) {
        sendJson(res, 403, { error: 'Headless host has been revoked.', code: 'HOST_REVOKED' });
        return;
      }
      if (this.pairedHostId) {
        sendJson(res, 409, { error: 'Headless host is already paired.', code: 'ALREADY_PAIRED' });
        return;
      }
      const raw = (await readJsonBody(req, this.maxBodyBytes)) as Partial<RemotePairChallengeRequest>;
      if (!this.verifyPairingKey(raw.pairingKey)) {
        sendJson(res, 403, { error: 'Invalid headless host pairing key.', code: 'PAIRING_KEY_INVALID' });
        return;
      }
      if (typeof raw.hostId !== 'string' || !raw.hostId.trim() || typeof raw.challengePayload !== 'string' || !raw.challengePayload.trim()) {
        sendJson(res, 400, { error: 'Missing hostId or challengePayload.', code: 'INVALID_PAIRING_INPUT' });
        return;
      }
      this.pendingHostId = raw.hostId.trim();
      const signatureBase64 = crypto.sign(null, Buffer.from(raw.challengePayload, 'utf8'), this.privateKey).toString('base64');
      sendJson(res, 200, {
        publicKeyPem: this.publicKeyPem,
        signatureBase64,
        capabilities: this.getCapabilities(),
        bootId: this.bootId,
        hostInstanceId: this.hostInstanceId,
        durableReceiptKnown: Boolean(this.stateDir && this.ledgerInitialized),
      });
      return;
    }

    if (method === 'POST' && pathname === '/v1/pair/activate') {
      if (this.closing) {
        sendJson(res, 503, { error: 'Headless host is shutting down.', code: 'HOST_CLOSING' });
        return;
      }
      if (this.revoked) {
        sendJson(res, 403, { error: 'Headless host has been revoked.', code: 'HOST_REVOKED' });
        return;
      }
      if (this.pairedHostId) {
        sendJson(res, 409, { error: 'Headless host is already paired.', code: 'ALREADY_PAIRED' });
        return;
      }
      const raw = (await readJsonBody(req, this.maxBodyBytes)) as Partial<RemotePairActivateRequest>;
      if (!this.verifyPairingKey(raw.pairingKey)) {
        sendJson(res, 403, { error: 'Invalid headless host pairing key.', code: 'PAIRING_KEY_INVALID' });
        return;
      }
      const hostId = typeof raw.hostId === 'string' ? raw.hostId.trim() : '';
      const sessionToken = typeof raw.sessionToken === 'string' ? raw.sessionToken.trim() : '';
      const fencingEpoch = typeof raw.fencingEpoch === 'number' ? raw.fencingEpoch : 0;
      const recoveryToken = typeof raw.recoveryToken === 'string' ? raw.recoveryToken.trim() : '';
      if (
        !hostId
        || (this.pendingHostId && this.pendingHostId !== hostId)
        || sessionToken.length < 16
        || !Number.isInteger(fencingEpoch)
        || fencingEpoch < 1
        || (raw.recoveryToken !== undefined && recoveryToken.length < 16)
      ) {
        sendJson(res, 400, { error: 'Invalid pairing activation payload.', code: 'INVALID_PAIRING_INPUT' });
        return;
      }
      if (recoveryToken && recoveryToken === sessionToken) {
        sendJson(res, 400, { error: 'Recovery proof token must be distinct from execution session token.', code: 'INVALID_PAIRING_INPUT' });
        return;
      }
      if (Array.isArray(raw.allowedRoots) && raw.allowedRoots.length > 0) {
        const checked: string[] = [];
        for (const root of raw.allowedRoots) {
          checked.push(assertPathWithinAllowedRoots(root, this.allowedRoots, this.allowlistOptions));
        }
        this.effectiveAllowedRoots = checked;
      }

      let tokenExpiresAtMs: number | undefined;
      if (raw.tokenExpiresAt !== undefined) {
        const parsedExp = typeof raw.tokenExpiresAt === 'string' ? Date.parse(raw.tokenExpiresAt) : Number.NaN;
        if (!Number.isFinite(parsedExp)) {
          sendJson(res, 400, { error: 'Invalid tokenExpiresAt timestamp.', code: 'INVALID_PAIRING_INPUT' });
          return;
        }
        if (parsedExp <= this.now().getTime()) {
          sendJson(res, 403, { error: 'Session token is already expired.', code: 'TOKEN_EXPIRED' });
          return;
        }
        tokenExpiresAtMs = parsedExp;
      }

      if (this.closing) {
        sendJson(res, 503, { error: 'Headless host is shutting down.', code: 'HOST_CLOSING' });
        return;
      }
      if (this.revoked) {
        sendJson(res, 403, { error: 'Headless host has been revoked.', code: 'HOST_REVOKED' });
        return;
      }
      if (this.pairedHostId) {
        sendJson(res, 409, { error: 'Headless host is already paired.', code: 'ALREADY_PAIRED' });
        return;
      }

      this.pairedHostId = hostId;
      this.pendingHostId = undefined;
      this.sessionTokenHash = sha256Hex(sessionToken);
      this.sessionTokenExpiresAtMs = tokenExpiresAtMs;
      this.recoveryTokenHash = recoveryToken ? sha256Hex(recoveryToken) : undefined;
      this.currentFencingEpoch = fencingEpoch;
      this.totalSessionOperations = 0;
      this.submissionTimestampsMs.length = 0;
      this.burnPairingKey();
      this.persistReceiptLedgerSync();
      const response: RemotePairActivateResponse = {
        activated: true,
        bootId: this.bootId,
        hostInstanceId: this.hostInstanceId,
        durableReceiptKnown: this.isDurableReceiptKnown(),
      };
      sendJson(res, 200, response);
      return;
    }

    // Narrowly scoped recovery-eligible routes: ONLY GET /v1/operations/:id and POST /v1/operations/:id/stop.
    const opStopMatch = /^\/v1\/operations\/([^/]+)\/stop$/.exec(pathname);
    if (method === 'POST' && opStopMatch) {
      const auth = this.verifyRecoveryOrBearer(req);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error, code: auth.code });
        return;
      }
      const opId = decodeURIComponent(opStopMatch[1]!);
      const raw = (await readJsonBody(req, this.maxBodyBytes)) as { reason?: string };
      const postAuth = auth.mode === 'recovery' ? this.verifyRecoveryProof(req) : this.verifyBearerToken(req);
      if (!postAuth.ok) {
        sendJson(res, postAuth.status, { error: postAuth.error, code: postAuth.code });
        return;
      }
      const op = this.operations.get(opId);
      if (!op) {
        sendJson(res, 404, { error: `Unknown operation: ${opId}`, code: 'OPERATION_NOT_FOUND' });
        return;
      }
      const reason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : 'Stopped by Lattice Aspect';
      const outcome = await this.stopOperationInternal(op, reason);
      sendJson(res, 200, outcome);
      return;
    }

    const opQueryMatch = /^\/v1\/operations\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && opQueryMatch) {
      const auth = this.verifyRecoveryOrBearer(req);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error, code: auth.code });
        return;
      }
      const opId = decodeURIComponent(opQueryMatch[1]!);
      const afterSeq = Math.max(0, Number.parseInt(parsedUrl.searchParams.get('afterSeq') ?? '0', 10) || 0);
      const effectiveHostId = this.pairedHostId ?? this.ledgerPairedHostId;
      const op = this.operations.get(opId);
      if (!op) {
        const notReceived: RemoteQueryOperationResponse = {
          status: 'not_received',
          ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
          events: [],
          artifacts: [],
          bootId: this.bootId,
          hostInstanceId: this.hostInstanceId,
          fencingEpoch: this.currentFencingEpoch,
          durableReceiptKnown: this.isDurableReceiptKnown(),
        };
        sendJson(res, 200, notReceived);
        return;
      }
      const status: RemoteQueryOperationResponse['status'] = op.state === 'starting'
        ? 'starting'
        : op.state === 'accepted' || op.state === 'running'
          ? 'running'
          : op.state === 'completed'
            || op.state === 'failed'
            || op.state === 'stopped'
            || op.state === 'not_received'
            || op.state === 'termination_uncertain'
            ? op.state
            : 'unknown';
      const response: RemoteQueryOperationResponse = {
        status,
        ...(effectiveHostId ? { hostId: effectiveHostId } : {}),
        events: op.events.filter((e) => e.seq > afterSeq).map((e) => ({ ...e })),
        ...(op.error ? { error: op.error } : {}),
        artifacts: [...op.artifacts.values()].map((a) => a.spec),
        ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
        bootId: this.bootId,
        hostInstanceId: this.hostInstanceId,
        fencingEpoch: this.currentFencingEpoch,
        durableReceiptKnown: this.isDurableReceiptKnown(),
      };
      sendJson(res, 200, response);
      return;
    }

    // All remaining routes require full execution Bearer session token (recovery proof is strictly denied).
    const auth = this.verifyBearerToken(req);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error, code: auth.code });
      return;
    }

    if (method === 'POST' && pathname === '/v1/session/rotate') {
      if (this.closing) {
        sendJson(res, 503, { error: 'Headless host is shutting down.', code: 'HOST_CLOSING' });
        return;
      }
      const raw = (await readJsonBody(req, this.maxBodyBytes)) as Partial<RemoteRotateEpochRequest>;
      const postAuth = this.verifyBearerToken(req);
      if (!postAuth.ok) {
        sendJson(res, postAuth.status, { error: postAuth.error, code: postAuth.code });
        return;
      }
      if (this.closing) {
        sendJson(res, 503, { error: 'Headless host is shutting down.', code: 'HOST_CLOSING' });
        return;
      }
      const newToken = typeof raw.newSessionToken === 'string' ? raw.newSessionToken.trim() : '';
      const newEpoch = typeof raw.newFencingEpoch === 'number' ? raw.newFencingEpoch : 0;
      if (newToken.length < 16 || !Number.isInteger(newEpoch) || newEpoch <= this.currentFencingEpoch) {
        sendJson(res, 409, { error: 'New fencing epoch must strictly advance current epoch.', code: 'STALE_FENCING_EPOCH' });
        return;
      }
      let newExpiresAtMs: number | undefined;
      if (raw.newTokenExpiresAt !== undefined) {
        const parsedExp = typeof raw.newTokenExpiresAt === 'string' ? Date.parse(raw.newTokenExpiresAt) : Number.NaN;
        if (!Number.isFinite(parsedExp)) {
          sendJson(res, 400, { error: 'Invalid newTokenExpiresAt timestamp.', code: 'INVALID_PAIRING_INPUT' });
          return;
        }
        if (parsedExp <= this.now().getTime()) {
          sendJson(res, 403, { error: 'New session token is already expired.', code: 'TOKEN_EXPIRED' });
          return;
        }
        newExpiresAtMs = parsedExp;
      }
      this.currentFencingEpoch = newEpoch;
      this.sessionTokenHash = sha256Hex(newToken);
      this.sessionTokenExpiresAtMs = newExpiresAtMs;
      this.persistReceiptLedgerSync();
      sendJson(res, 200, { fencingEpoch: this.currentFencingEpoch });
      return;
    }

    if (method === 'POST' && pathname === '/v1/revoke') {
      const raw = (await readJsonBody(req, this.maxBodyBytes)) as { reason?: string };
      const postAuth = this.verifyBearerToken(req);
      if (!postAuth.ok) {
        sendJson(res, postAuth.status, { error: postAuth.error, code: postAuth.code });
        return;
      }
      const reason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : 'Revoked by Lattice Aspect';
      // Immediately set admission fence and wipe execution credentials (retaining only recovery proof for Stop/status).
      this.revoked = true;
      this.sessionTokenHash = undefined;
      this.sessionTokenExpiresAtMs = undefined;
      this.burnPairingKey();
      const operations = await this.stopAllActiveOperations(reason);
      const allTerminated = operations.every((o) => o.terminationStatus === 'confirmed_stopped');
      const payload: RemoteRevokeHostResponse = {
        revoked: true,
        credentialsRevoked: true,
        operations,
        allTerminated,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST' && pathname === '/v1/operations') {
      if (this.closing) {
        sendJson(res, 503, { error: 'Headless host is shutting down; refusing new operations.', code: 'HOST_CLOSING' });
        return;
      }
      const raw = (await readJsonBody(req, this.maxBodyBytes)) as Partial<RemoteSubmitOperationPayload>;
      const postAuth = this.verifyBearerToken(req);
      if (!postAuth.ok) {
        sendJson(res, postAuth.status, { error: postAuth.error, code: postAuth.code });
        return;
      }
      if (this.closing) {
        sendJson(res, 503, { error: 'Headless host is shutting down; refusing new operations.', code: 'HOST_CLOSING' });
        return;
      }
      const operationId = typeof raw.operationId === 'string' ? raw.operationId.trim() : '';
      const orderingScope = typeof raw.orderingScope === 'string' ? raw.orderingScope.trim() : '';
      const hostId = typeof raw.hostId === 'string' ? raw.hostId.trim() : '';
      if (!operationId || !orderingScope || hostId !== this.pairedHostId) {
        sendJson(res, 400, { error: 'Invalid operationId, orderingScope, or hostId mismatch.', code: 'INVALID_OPERATION' });
        return;
      }

      let provider: AllowedBackend;
      try {
        provider = assertAllowedBackend(raw.provider ?? '', 'provider');
      } catch {
        sendJson(res, 400, { error: `Unsupported or retired provider: ${String(raw.provider)}`, code: 'UNSUPPORTED_BACKEND' });
        return;
      }

      const epoch = typeof raw.fencingEpoch === 'number' ? raw.fencingEpoch : 0;
      if (!Number.isInteger(epoch) || epoch < this.currentFencingEpoch) {
        sendJson(res, 409, {
          error: `Rejected stale fencing epoch ${String(raw.fencingEpoch)} (current ${this.currentFencingEpoch}).`,
          code: 'STALE_FENCING_EPOCH',
        });
        return;
      }
      if (epoch > this.currentFencingEpoch) {
        sendJson(res, 409, {
          error: `Fencing epoch ${epoch} exceeds active host epoch ${this.currentFencingEpoch}.`,
          code: 'FENCING_EPOCH_MISMATCH',
        });
        return;
      }

      // Enforce zero ambient vault/secret forwarding + strict explicit env allowlist (Orion §19) + root allowlist
      // and pre-validate stand-in payload paths BEFORE reserving a slot so invalid/403 requests never leak slots.
      assertNoAmbientSecretForwarding({
        env: raw.env,
        mounts: raw.mounts as readonly (string | MountForwardingSpec)[] | undefined,
        vaultPaths: this.allowlistOptions?.vaultPaths,
        homeDir: this.allowlistOptions?.homeDir,
      });
      const safeTaskEnv = assertAllowedTaskEnv(raw.env, this.allowlistOptions);
      const safeWorktreePath = assertPathWithinAllowedRoots(raw.worktreePath ?? '', this.effectiveAllowedRoots, this.allowlistOptions);
      const safeCwd = assertPathWithinAllowedRoots(raw.cwd ?? safeWorktreePath, this.effectiveAllowedRoots, this.allowlistOptions);
      const prepared = this.prepareStandInPayload(safeWorktreePath, operationId, raw.payload);

      // Synchronous duplicate check and admission/resource bounds (BC-1 / Orion D-2) BEFORE reserving or spawning.
      if (this.operations.has(operationId)) {
        sendJson(res, 409, { error: `Duplicate operation: ${operationId}`, code: 'DUPLICATE_OPERATION' });
        return;
      }
      const nowMs = this.now().getTime();
      if (this.countActiveOperations() >= this.maxConcurrentOperations) {
        sendJson(res, 429, {
          error: `Host concurrent operation capacity reached (${this.maxConcurrentOperations}).`,
          code: 'CAPACITY_EXCEEDED',
        });
        return;
      }
      if (this.totalSessionOperations >= this.maxTotalOperationsPerSession) {
        sendJson(res, 429, {
          error: `Host session operation capacity reached (${this.maxTotalOperationsPerSession}).`,
          code: 'CAPACITY_EXCEEDED',
        });
        return;
      }
      this.pruneRateWindow(nowMs);
      if (this.submissionTimestampsMs.length >= this.maxOperationsPerMinute) {
        sendJson(res, 429, {
          error: `Host operation rate limit exceeded (${this.maxOperationsPerMinute}/minute).`,
          code: 'RATE_LIMITED',
        });
        return;
      }

      // Synchronously reserve operationId slot BEFORE spawning child so concurrent same-ID requests
      // cannot double-spawn and Stop/Revoke/Close immediately see the reserved `'starting'` operation.
      const op: RemoteHostOperation = {
        operationId,
        orderingScope,
        provider,
        worktreePath: safeWorktreePath,
        cwd: safeCwd,
        fencingEpoch: epoch,
        mutating: raw.mutating !== false,
        state: 'starting',
        events: [],
        artifacts: new Map(),
        cancelRequested: false,
        outputBytes: 0,
        outputTruncated: false,
      };
      this.appendEvent(op, 'accepted', { hostId, provider, fencingEpoch: epoch });
      this.appendEvent(op, 'started', {
        worktreePath: safeWorktreePath,
        cwd: safeCwd,
      });

      this.operations.set(operationId, op);
      this.submissionTimestampsMs.push(nowMs);
      this.totalSessionOperations += 1;
      // Write-ahead receipt persistence BEFORE spawning child process.
      this.persistReceiptLedgerSync();

      await this.startStandInTask(op, prepared, safeTaskEnv);

      // Re-verify live revocation / closing / epoch / expiry across the async process-identity boundary.
      // NEVER drop or discard the operation custody record or stop result!
      const postSpawnAuth = this.verifyBearerToken(req);
      const epochChanged = epoch !== this.currentFencingEpoch;
      if (!postSpawnAuth.ok || epochChanged || this.closing) {
        const stopReason = this.closing
          ? 'Host closing while starting operation'
          : !postSpawnAuth.ok
            ? 'Revoked or token expired while starting operation'
            : 'Fencing epoch rotated while starting operation';
        const stopRes = await this.stopOperationInternal(op, stopReason);
        const terminationStatus: 'confirmed_stopped' | 'termination_uncertain' = (stopRes.stopped && stopRes.identityVerified)
          ? 'confirmed_stopped'
          : 'termination_uncertain';
        if (this.closing) {
          sendJson(res, 503, {
            error: 'Headless host is shutting down; operation startup was aborted.',
            code: 'HOST_CLOSING',
            operationId: op.operationId,
            terminationStatus,
            verified: stopRes.identityVerified,
            ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
          });
        } else if (!postSpawnAuth.ok) {
          sendJson(res, postSpawnAuth.status, {
            error: postSpawnAuth.error,
            code: postSpawnAuth.code,
            operationId: op.operationId,
            terminationStatus,
            verified: stopRes.identityVerified,
            ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
          });
        } else {
          sendJson(res, 409, {
            error: `Fencing epoch ${epoch} became stale during operation startup (current ${this.currentFencingEpoch}).`,
            code: 'STALE_FENCING_EPOCH',
            operationId: op.operationId,
            terminationStatus,
            verified: stopRes.identityVerified,
            ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
          });
        }
        return;
      }

      // If Stop was requested while identity capture was in flight, ensure stop completes truthfully.
      if (op.cancelRequested) {
        await this.stopOperationInternal(op, op.cancelReason ?? 'Stopped while starting');
        sendJson(res, 201, {
          operationId: op.operationId,
          ...(this.pairedHostId ? { hostId: this.pairedHostId } : {}),
          state: op.state,
          lastSeq: op.events.at(-1)?.seq ?? 0,
          events: op.events.map((e) => ({ ...e })),
          ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
          bootId: this.bootId,
          hostInstanceId: this.hostInstanceId,
          fencingEpoch: this.currentFencingEpoch,
        });
        return;
      }

      // Transition out of 'starting' and replay any child exit that occurred during identity capture.
      if (op.state === 'starting') {
        op.state = 'running';
        if (op.earlyExit) {
          const exit = op.earlyExit;
          op.earlyExit = undefined;
          if (exit.error) {
            op.state = 'failed';
            op.error = exit.error;
            this.appendEvent(op, 'failed', { error: exit.error });
            this.persistReceiptLedgerSync();
          } else if (op.finalizeArtifactExit) {
            op.finalizeArtifactExit(exit.code);
          } else {
            this.applySleepExit(op, exit.code, exit.signal);
          }
        } else {
          this.persistReceiptLedgerSync();
        }
      }

      sendJson(res, 201, {
        operationId: op.operationId,
        ...(this.pairedHostId ? { hostId: this.pairedHostId } : {}),
        state: op.state,
        lastSeq: op.events.at(-1)?.seq ?? 0,
        events: op.events.map((e) => ({ ...e })),
        ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
        bootId: this.bootId,
        hostInstanceId: this.hostInstanceId,
        fencingEpoch: this.currentFencingEpoch,
      });
      return;
    }

    const artMatch = /^\/v1\/operations\/([^/]+)\/artifacts\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && artMatch) {
      const opId = decodeURIComponent(artMatch[1]!);
      const artId = decodeURIComponent(artMatch[2]!);
      const op = this.operations.get(opId);
      if (!op) {
        sendJson(res, 404, { error: `Unknown operation: ${opId}`, code: 'OPERATION_NOT_FOUND' });
        return;
      }
      const art = op.artifacts.get(artId);
      if (!art) {
        sendJson(res, 404, { error: `Artifact not found: ${artId}`, code: 'ARTIFACT_NOT_FOUND' });
        return;
      }
      const payload: RemotePullArtifactResponse = {
        spec: art.spec,
        contentBase64: art.bytes.toString('base64'),
      };
      sendJson(res, 200, payload);
      return;
    }

    sendJson(res, 404, { error: `Not found: ${method} ${pathname}`, code: 'NOT_FOUND' });
  }

  async start(): Promise<HeadlessHostServerReadyInfo> {
    if (this.server) {
      return this.getReadyInfo();
    }

    this.hostProcessIdentity = await captureTaskProcessIdentityAsync(process.pid, this.processInspector, process.execPath);

    // If a durable ledger rehydrated any previously in-flight operations, verify their OS process identity asynchronously.
    for (const op of this.operations.values()) {
      if (op.state === 'termination_uncertain' && op.processIdentity) {
        const ver = await verifyTaskProcessIdentityAsync(op.processIdentity, this.processInspector);
        if (ver === 'alive_verified') {
          op.error = 'Recovered live child from durable ledger after host restart; custody remains active.';
        }
      }
    }

    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err: unknown) => {
        if (err instanceof HeadlessHostAllowlistError) {
          sendJson(res, 403, { error: err.message, code: err.code });
          return;
        }
        const status = err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : 500;
        const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'INTERNAL_ERROR';
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, status, { error: message, code });
      });
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.requestedPort, this.bindHost, () => {
        srv.off('error', reject);
        resolve();
      });
    });

    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new Error('Failed to resolve bound loopback TCP port for lattice-host.');
    }

    this.server = srv;
    this.boundPort = addr.port;
    return this.getReadyInfo();
  }

  getReadyInfo(): HeadlessHostServerReadyInfo {
    if (!this.server || this.boundPort <= 0) {
      throw new Error('HeadlessHostLoopbackServer has not been started.');
    }
    return {
      ready: true,
      host: this.bindHost,
      port: this.boundPort,
      endpoint: `http://${this.bindHost}:${this.boundPort}`,
      protocolVersion: 1,
      platform: normalizePlatform(),
      keyFingerprint: this.keyFingerprint,
      bootId: this.bootId,
      hostInstanceId: this.hostInstanceId,
      fencingEpoch: this.currentFencingEpoch,
      durableReceiptKnown: this.isDurableReceiptKnown(),
      allowedRoots: [...this.allowedRoots],
      processIdentity: { ...this.hostProcessIdentity },
    };
  }

  async close(): Promise<HeadlessHostCloseResult> {
    // Immediately set admission fence so no new operation can enter while shutting down.
    this.closing = true;
    this.burnPairingKey();
    const operations = await this.stopAllActiveOperations('Headless host shutting down');
    const allTerminated = operations.every((o) => o.terminationStatus === 'confirmed_stopped');
    const srv = this.server;
    this.server = undefined;
    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    return { closed: true, operations, allTerminated };
  }
}
