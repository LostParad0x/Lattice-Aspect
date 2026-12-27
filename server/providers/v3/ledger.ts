import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TurnSignal } from '../../../shared/limits.js';
import { writeFileDurable } from '../../lib/durable-write.js';
import { isProviderId, type ProviderId, type TurnResourceState } from './contract.js';

/**
 * Clean-slate `SendLedger` (Requirement #3):
 * - Persists atomically on disk under `<dataDir>/provider-v3/send-ledger.json` via temp+fsync+rename (`writeFileDurable`).
 *   In-memory mode is allowed ONLY when explicitly requested by a unit test with `{ inMemory: true }`.
 * - Records turn intent BEFORE submission (Phase 0).
 * - Enforces generation & fencing-epoch monotonicity per ordering scope.
 * - Strict Phase 0 / Phase 1 boundary:
 *   - Phase 0 (`pre-dispatch`): deterministic fallback / pre-submission retry is permitted.
 *   - Phase 1 (`submission-begun` / `submitted` / `acknowledged`): fallback is FORBIDDEN;
 *     disconnects or restarts reconcile conservatively to `unknown` (`executionEnded: false`, `autoResend: false`).
 * - Never auto-resends an `unknown` turn.
 */

export const SEND_LEDGER_VERSION = 1 as const;
export const SEND_LEDGER_RELATIVE_PATH = path.join('provider-v3', 'send-ledger.json');
export const SEND_LEDGER_CORRUPT_ALERT_RELATIVE_PATH = path.join('provider-v3', 'send-ledger.corrupt-alert.json');

export interface SendLedgerCorruptAlert {
  readonly quarantinedFile: string;
  readonly reason: string;
  readonly detectedAt: string;
  readonly acknowledged: boolean;
  readonly acknowledgedAt?: string;
  readonly acknowledgedNote?: string;
  readonly quarantineMoved: boolean;
  readonly quarantineError?: string;
  readonly affectedConversations: readonly string[];
  readonly unparseable: boolean;
  readonly affectedProviders?: Readonly<Record<string, ProviderId>>;
  readonly unknownsSeeded?: boolean;
}

export interface AcknowledgeCorruptLedgerResult {
  readonly ok: boolean;
  readonly acknowledged: boolean;
  readonly error?: string;
  readonly quarantinedFile?: string;
  readonly affectedConversations: readonly string[];
  readonly unparseable: boolean;
  readonly alert?: SendLedgerCorruptAlert;
}

const SAFE_TERMINAL_LEDGER_STATUSES = new Set(['completed', 'failed', 'failed_before_submit', 'cancelled']);
const MAX_CORRUPT_FRAGMENT_BYTES = 64 * 1024;

export function corruptLedgerUnknownOperationId(quarantinedFile: string, sessionId: string): string {
  const digest = crypto.createHash('sha256').update(`${quarantinedFile}\0${sessionId}`).digest('hex').slice(0, 20);
  return `v3-unknown:corrupt-${digest}`;
}

function recordCorruptCandidateEntry(
  obj: Record<string, unknown>,
  affected: Set<string>,
  providers: Record<string, ProviderId>,
): boolean {
  const rawId = typeof obj.sessionId === 'string'
    ? obj.sessionId
    : typeof obj.conversationId === 'string'
      ? obj.conversationId
      : '';
  const convId = rawId.trim();
  if (!convId || convId.length > 180) return false;
  const status = typeof obj.status === 'string' ? obj.status : undefined;
  const phase = typeof obj.phase === 'string' ? obj.phase : undefined;
  const isSafeTerminal = status !== undefined && SAFE_TERMINAL_LEDGER_STATUSES.has(status) && phase !== 'phase1_submitted';
  if (!isSafeTerminal) {
    affected.add(convId);
    if (isProviderId(obj.provider) && !providers[convId]) {
      providers[convId] = obj.provider;
    }
  }
  return true;
}

/**
 * Best-effort scan of a corrupt `send-ledger.json` payload to identify every unique conversation
 * (`sessionId` / `conversationId`) whose record was non-terminal, in-flight, `unknown`, or truncated.
 */
export function scanCorruptLedgerContent(raw: string): {
  readonly affectedConversations: readonly string[];
  readonly unparseable: boolean;
  readonly affectedProviders: Readonly<Record<string, ProviderId>>;
} {
  const affected = new Set<string>();
  const providers: Record<string, ProviderId> = {};
  if (!raw.trim()) {
    return { affectedConversations: [], unparseable: false, affectedProviders: {} };
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const candidate = parsed as { entries?: unknown };
      if (Array.isArray(candidate.entries)) {
        let unparseable = false;
        for (const item of candidate.entries) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            unparseable = true;
            continue;
          }
          if (!recordCorruptCandidateEntry(item as Record<string, unknown>, affected, providers)) {
            unparseable = true;
          }
        }
        return { affectedConversations: [...affected], unparseable, affectedProviders: providers };
      }
      return { affectedConversations: [], unparseable: true, affectedProviders: {} };
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          recordCorruptCandidateEntry(item as Record<string, unknown>, affected, providers);
        }
      }
      return { affectedConversations: [...affected], unparseable: true, affectedProviders: providers };
    }
    return { affectedConversations: [], unparseable: true, affectedProviders: {} };
  } catch {
    // Syntactically invalid / truncated JSON: scan balanced object fragments first, then trailing truncated text.
  }

  const stack: number[] = [];
  const spans: Array<[number, number]> = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      stack.push(i);
    } else if (ch === '}' && stack.length > 0) {
      const start = stack.pop()!;
      if (i - start + 1 <= MAX_CORRUPT_FRAGMENT_BYTES) {
        spans.push([start, i]);
      }
    }
  }

  // Prefer outermost complete entry objects so nested objects (resolution, signal) stay covered.
  spans.sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]));
  const consumed: Array<[number, number]> = [];
  const isConsumed = (start: number, end: number): boolean =>
    consumed.some(([cs, ce]) => start >= cs && end <= ce);

  for (const [start, end] of spans) {
    if (isConsumed(start, end)) continue;
    const slice = raw.slice(start, end + 1);
    if (!slice.includes('"sessionId"') && !slice.includes('"conversationId"')) continue;
    try {
      const obj = JSON.parse(slice) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        if (recordCorruptCandidateEntry(obj as Record<string, unknown>, affected, providers)) {
          consumed.push([start, end]);
        }
      }
    } catch {
      // Leave unparseable region for regex scan below.
    }
  }

  let remainder = raw;
  if (consumed.length > 0) {
    consumed.sort((a, b) => a[0] - b[0]);
    const parts: string[] = [];
    let cursor = 0;
    for (const [cs, ce] of consumed) {
      if (cs > cursor) parts.push(raw.slice(cursor, cs));
      parts.push(' ');
      cursor = Math.max(cursor, ce + 1);
    }
    if (cursor < raw.length) parts.push(raw.slice(cursor));
    remainder = parts.join('');
  }

  const idPattern = /"(?:sessionId|conversationId)"\s*:\s*"([^"\\\r\n]{1,180})"/g;
  for (let match = idPattern.exec(remainder); match !== null; match = idPattern.exec(remainder)) {
    const convId = match[1]?.trim() ?? '';
    if (!convId) continue;
    affected.add(convId);
    if (!providers[convId]) {
      const windowStart = Math.max(0, match.index - 200);
      const windowEnd = Math.min(remainder.length, match.index + match[0].length + 250);
      const provMatch = /"provider"\s*:\s*"([a-z]+)"/.exec(remainder.slice(windowStart, windowEnd));
      if (provMatch && isProviderId(provMatch[1])) {
        providers[convId] = provMatch[1];
      }
    }
  }

  return { affectedConversations: [...affected], unparseable: true, affectedProviders: providers };
}

function normalizeAffectedConversations(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && trimmed.length <= 180) seen.add(trimmed);
    }
  }
  return [...seen];
}

function normalizeAffectedProviders(value: unknown): Record<string, ProviderId> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, ProviderId> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.trim();
    if (key && key.length <= 180 && isProviderId(v)) {
      out[key] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function corruptLedgerAlertPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), SEND_LEDGER_CORRUPT_ALERT_RELATIVE_PATH);
}

/** Reads the durable corrupt-ledger alert file if present; fails closed as unacknowledged if the alert file itself is unreadable. */
export function readCorruptLedgerAlert(dataDir: string): SendLedgerCorruptAlert | undefined {
  const filePath = corruptLedgerAlertPath(dataDir);
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SendLedgerCorruptAlert> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Alert root must be a JSON object.');
    }
    if (typeof parsed.quarantinedFile !== 'string' || !parsed.quarantinedFile.trim()) {
      throw new Error('Alert quarantinedFile is missing.');
    }
    const affectedProviders = normalizeAffectedProviders(parsed.affectedProviders);
    return {
      quarantinedFile: parsed.quarantinedFile,
      reason: typeof parsed.reason === 'string' && parsed.reason ? parsed.reason : 'Corrupt send-ledger.json quarantined.',
      detectedAt: typeof parsed.detectedAt === 'string' && parsed.detectedAt ? parsed.detectedAt : new Date(0).toISOString(),
      acknowledged: parsed.acknowledged === true,
      quarantineMoved: parsed.quarantineMoved === true,
      ...(typeof parsed.quarantineError === 'string' && parsed.quarantineError ? { quarantineError: parsed.quarantineError } : {}),
      affectedConversations: normalizeAffectedConversations(parsed.affectedConversations),
      unparseable: typeof parsed.unparseable === 'boolean' ? parsed.unparseable : true,
      ...(affectedProviders ? { affectedProviders } : {}),
      ...(parsed.unknownsSeeded === true ? { unknownsSeeded: true } : {}),
      ...(typeof parsed.acknowledgedAt === 'string' && parsed.acknowledgedAt ? { acknowledgedAt: parsed.acknowledgedAt } : {}),
      ...(typeof parsed.acknowledgedNote === 'string' && parsed.acknowledgedNote ? { acknowledgedNote: parsed.acknowledgedNote } : {}),
    };
  } catch (err) {
    return {
      quarantinedFile: path.basename(filePath),
      reason: `Corrupt ledger alert file could not be read safely (${err instanceof Error ? err.message : String(err)}).`,
      detectedAt: new Date().toISOString(),
      acknowledged: false,
      quarantineMoved: false,
      affectedConversations: [],
      unparseable: true,
    };
  }
}

/**
 * Marks the durable corrupt-ledger alert as explicitly acknowledged by a human while keeping the
 * quarantined `.corrupt-*.json` file intact. Refuses fail-closed (`LEDGER_QUARANTINE_INCOMPLETE`)
 * if the quarantine move did not succeed or the original corrupt `send-ledger.json` is still present.
 */
export function acknowledgeCorruptLedgerAlert(dataDir: string, note?: string): SendLedgerCorruptAlert | undefined {
  const existing = readCorruptLedgerAlert(dataDir);
  if (!existing) return undefined;
  const resolvedDir = path.resolve(dataDir);
  const ledgerPath = path.join(resolvedDir, SEND_LEDGER_RELATIVE_PATH);
  if (existing.quarantineMoved !== true) {
    throw Object.assign(
      new Error(
        `Cannot acknowledge corrupt send-ledger alert: quarantine move failed or was not confirmed${existing.quarantineError ? ` (${existing.quarantineError})` : ''}.`,
      ),
      { code: 'LEDGER_QUARANTINE_INCOMPLETE', alert: existing },
    );
  }
  if (!existing.acknowledged && fs.existsSync(ledgerPath)) {
    throw Object.assign(
      new Error(
        `Cannot acknowledge corrupt send-ledger alert while original '${SEND_LEDGER_RELATIVE_PATH}' is still present unquarantined on disk.`,
      ),
      { code: 'LEDGER_QUARANTINE_INCOMPLETE', alert: existing },
    );
  }

  const quarantinedPath = path.join(path.dirname(ledgerPath), existing.quarantinedFile);
  const mergedAffected = new Set<string>(existing.affectedConversations);
  const mergedProviders: Record<string, ProviderId> = { ...(existing.affectedProviders ?? {}) };
  let mergedUnparseable = existing.unparseable;
  if (fs.existsSync(quarantinedPath)) {
    try {
      const qRaw = fs.readFileSync(quarantinedPath, 'utf8');
      const rescanned = scanCorruptLedgerContent(qRaw);
      for (const id of rescanned.affectedConversations) mergedAffected.add(id);
      for (const [k, v] of Object.entries(rescanned.affectedProviders)) {
        if (!mergedProviders[k]) mergedProviders[k] = v;
      }
      mergedUnparseable = mergedUnparseable || rescanned.unparseable;
    } catch {
      mergedUnparseable = true;
    }
  }

  const trimmedNote = note?.trim();
  const updated: SendLedgerCorruptAlert = {
    quarantinedFile: existing.quarantinedFile,
    reason: existing.reason,
    detectedAt: existing.detectedAt,
    acknowledged: true,
    quarantineMoved: true,
    affectedConversations: [...mergedAffected],
    unparseable: mergedUnparseable,
    ...(Object.keys(mergedProviders).length > 0 ? { affectedProviders: mergedProviders } : {}),
    ...(existing.unknownsSeeded === true ? { unknownsSeeded: true } : {}),
    acknowledgedAt: new Date().toISOString(),
    ...(trimmedNote ? { acknowledgedNote: trimmedNote.slice(0, 1000) } : {}),
  };
  writeFileDurable(corruptLedgerAlertPath(resolvedDir), JSON.stringify(updated, null, 2));
  return updated;
}

export interface SendLedgerOptions {
  /** Data directory where `<dataDir>/provider-v3/send-ledger.json` is stored atomically. Required unless `inMemory: true`. */
  readonly dataDir?: string;
  /** Explicit unit-test-only opt-in to disable disk persistence. NEVER the production default. */
  readonly inMemory?: boolean;
}

export type LedgerPhase = 'phase0_intent' | 'phase1_submitted' | 'terminal';

export type LedgerEntryStatus =
  | 'intent'
  | 'submission_begun'
  | 'acknowledged'
  | 'completed'
  | 'failed_before_submit'
  | 'failed'
  | 'cancelled'
  | 'unknown';

export interface LedgerEntry {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly sessionId: string;
  readonly provider: ProviderId;
  readonly fencingEpoch: number;
  readonly generation?: string;
  readonly nativeTurnId?: string;
  readonly intentDigest: string;
  readonly phase: LedgerPhase;
  readonly status: LedgerEntryStatus;
  readonly executionEnded: boolean;
  readonly autoResend: boolean;
  readonly resourceState: 'not_allocated' | 'held' | TurnResourceState;
  readonly error?: string;
  readonly signal?: TurnSignal;
  readonly resolution?: {
    readonly source: 'provider' | 'user';
    readonly verdict: string;
    readonly at: string;
  };
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface PersistedLedgerSnapshot {
  readonly version: typeof SEND_LEDGER_VERSION;
  readonly entries: readonly LedgerEntry[];
  readonly scopeEpochs: Readonly<Record<string, number>>;
}

const IN_FLIGHT_RESTART_STATUSES = new Set<string>(['submission_begun', 'submitting', 'acknowledged', 'running']);

export interface RecordIntentInput {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly sessionId: string;
  readonly provider: ProviderId;
  readonly fencingEpoch: number;
  readonly text: string;
  readonly metadataDigest?: string;
}

export interface HostProbeOutcome {
  readonly status: 'not_received' | 'starting' | 'running' | 'completed' | 'failed' | 'stopped' | 'unknown' | 'unreachable';
  readonly nativeTurnId?: string;
  readonly error?: string;
  readonly signal?: TurnSignal;
  readonly executionEnded?: boolean;
  readonly resourceState?: TurnResourceState;
}

export interface ReconcileDecision {
  readonly operationId: string;
  readonly action: 'none' | 'retry_phase0' | 'reattach' | 'settled_completed' | 'settled_failed' | 'settled_cancelled' | 'marked_unknown';
  readonly autoResendAllowed: boolean;
  readonly entry: LedgerEntry;
}

function digestIntent(input: RecordIntentInput): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      orderingScope: input.orderingScope,
      sessionId: input.sessionId,
      provider: input.provider,
      fencingEpoch: input.fencingEpoch,
      text: input.text,
      metadataDigest: input.metadataDigest ?? null,
    }))
    .digest('hex');
}

export class SendLedger {
  private readonly entries = new Map<string, LedgerEntry>();
  private readonly scopeEpochs = new Map<string, number>();
  private readonly issuedEpochs = new Map<string, number>();
  private readonly ledgerFilePath: string | undefined;
  private readonly dataDirPath: string | undefined;
  private readonly _recoveredUnknownIds: string[] = [];

  constructor(options: SendLedgerOptions = {}) {
    if (options.inMemory === true) {
      this.ledgerFilePath = undefined;
      this.dataDirPath = undefined;
      return;
    }
    const dir = options.dataDir?.trim();
    if (!dir) {
      throw Object.assign(
        new Error('SendLedger requires an explicit dataDir for durable on-disk persistence (pass { inMemory: true } only in unit tests).'),
        { code: 'LEDGER_DATA_DIR_REQUIRED' },
      );
    }
    this.dataDirPath = path.resolve(dir);
    this.ledgerFilePath = path.join(this.dataDirPath, SEND_LEDGER_RELATIVE_PATH);
    this.loadFromDisk();
  }

  get filePath(): string | undefined {
    return this.ledgerFilePath;
  }

  get alertFilePath(): string | undefined {
    return this.dataDirPath ? corruptLedgerAlertPath(this.dataDirPath) : undefined;
  }

  static readCorruptAlert(dataDir: string): SendLedgerCorruptAlert | undefined {
    return readCorruptLedgerAlert(dataDir);
  }

  static acknowledgeCorruptLedger(dataDir: string, note?: string): SendLedgerCorruptAlert | undefined {
    return acknowledgeCorruptLedgerAlert(dataDir, note);
  }

  readCorruptAlert(): SendLedgerCorruptAlert | undefined {
    return this.dataDirPath ? readCorruptLedgerAlert(this.dataDirPath) : undefined;
  }

  acknowledgeCorruptLedger(note?: string): SendLedgerCorruptAlert | undefined {
    if (!this.dataDirPath) return undefined;
    const acked = acknowledgeCorruptLedgerAlert(this.dataDirPath, note);
    if (acked) {
      return this.seedAcknowledgedCorruptUnknowns(acked);
    }
    return undefined;
  }

  /**
   * Seeds deterministic unresolved `unknown` ledger entries for every affected conversation named in an
   * acknowledged corrupt-ledger alert so each affected conversation still requires an explicit human
   * verdict before accepting new sends.
   */
  seedAcknowledgedCorruptUnknowns(alert: SendLedgerCorruptAlert): SendLedgerCorruptAlert {
    if (!this.dataDirPath || !alert.acknowledged || alert.unknownsSeeded) return alert;
    if (alert.affectedConversations.length === 0) return alert;
    const nowIso = new Date().toISOString();
    let mutated = false;
    for (const convId of alert.affectedConversations) {
      const opId = corruptLedgerUnknownOperationId(alert.quarantinedFile, convId);
      if (this.entries.has(opId)) continue;
      const provider: ProviderId = alert.affectedProviders?.[convId] ?? 'claude';
      const epoch = this.nextEpoch(convId);
      this.scopeEpochs.set(convId, Math.max(this.scopeEpochs.get(convId) ?? 0, epoch));
      const seeded: LedgerEntry = {
        operationId: opId,
        orderingScope: convId,
        sessionId: convId,
        provider,
        fencingEpoch: epoch,
        intentDigest: crypto.createHash('sha256').update(opId).digest('hex'),
        phase: 'terminal',
        status: 'unknown',
        executionEnded: false,
        autoResend: false,
        resourceState: 'release_unconfirmed',
        error: `Prior send-ledger.json was corrupt and quarantined at '${alert.quarantinedFile}'. Record an explicit verdict before sending another turn.`,
        createdAt: alert.detectedAt,
        updatedAt: nowIso,
      };
      this.entries.set(opId, seeded);
      this._recoveredUnknownIds.push(opId);
      mutated = true;
    }
    if (mutated) {
      this.persist();
    }
    const finalized: SendLedgerCorruptAlert = { ...alert, unknownsSeeded: true };
    writeFileDurable(corruptLedgerAlertPath(this.dataDirPath), JSON.stringify(finalized, null, 2));
    return finalized;
  }

  /** Operation IDs that were still in-flight on disk at load time and conservatively settled to `unknown` (`autoResend: false`). */
  get recoveredUnknownIds(): readonly string[] {
    return [...this._recoveredUnknownIds];
  }

  /**
   * Alert-first corrupt ledger quarantine (J2/J3):
   * 1. Persist `send-ledger.corrupt-alert.json` BEFORE moving `send-ledger.json`.
   *    If the alert write throws, leave `send-ledger.json` untouched on disk and fail closed immediately.
   * 2. Rename `send-ledger.json` -> `send-ledger.corrupt-<ts>.json`.
   * 3. Atomically update the alert with `quarantineMoved: true` (or `quarantineMoved: false, quarantineError`).
   */
  private handleCorruptLedger(kind: 'unreadable' | 'corrupt', reason: string, raw?: string): never {
    const ledgerPath = this.ledgerFilePath!;
    const alertPath = corruptLedgerAlertPath(this.dataDirPath!);
    const dir = path.dirname(ledgerPath);
    const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const targetName = `send-ledger.corrupt-${stamp}.json`;
    const targetPath = path.join(dir, targetName);
    const scan = raw !== undefined
      ? scanCorruptLedgerContent(raw)
      : { affectedConversations: [] as readonly string[], unparseable: true, affectedProviders: {} as Readonly<Record<string, ProviderId>> };

    const initialAlert: SendLedgerCorruptAlert = {
      quarantinedFile: targetName,
      reason,
      detectedAt: new Date().toISOString(),
      acknowledged: false,
      quarantineMoved: false,
      affectedConversations: scan.affectedConversations,
      unparseable: scan.unparseable,
      ...(Object.keys(scan.affectedProviders).length > 0 ? { affectedProviders: scan.affectedProviders } : {}),
    };

    try {
      writeFileDurable(alertPath, JSON.stringify(initialAlert, null, 2));
    } catch (alertErr) {
      const alertErrMsg = alertErr instanceof Error ? alertErr.message : String(alertErr);
      throw Object.assign(
        new Error(
          `SendLedger file is ${kind} (${reason}); failed to write corrupt-ledger alert (${alertErrMsg}), so ${path.basename(ledgerPath)} was left intact on disk.`,
        ),
        { code: 'LEDGER_CORRUPT', alertWriteFailed: true },
      );
    }

    let moved = false;
    let moveError: string | undefined;
    try {
      fs.renameSync(ledgerPath, targetPath);
      moved = true;
    } catch (err) {
      moveError = err instanceof Error ? err.message : String(err);
    }

    let finalAlert: SendLedgerCorruptAlert = moved
      ? { ...initialAlert, quarantineMoved: true }
      : { ...initialAlert, quarantineMoved: false, quarantineError: moveError ?? 'Quarantine rename failed.' };

    try {
      writeFileDurable(alertPath, JSON.stringify(finalAlert, null, 2));
    } catch (updateErr) {
      const updateMsg = updateErr instanceof Error ? updateErr.message : String(updateErr);
      finalAlert = {
        ...initialAlert,
        quarantineMoved: false,
        quarantineError: moved
          ? `Quarantine moved to ${targetName}, but alert update failed (${updateMsg}).`
          : `${moveError ?? 'Quarantine rename failed.'} (alert update also failed: ${updateMsg})`,
      };
    }

    throw Object.assign(
      new Error(
        moved
          ? `SendLedger file is ${kind} (${reason}); kept aside at ${targetName}.`
          : `SendLedger file is ${kind} (${reason}); quarantine move failed (${moveError ?? 'unknown error'}) and ${path.basename(ledgerPath)} remains on disk.`,
      ),
      { code: 'LEDGER_CORRUPT', ...(moved ? { quarantinedPath: targetPath } : {}), alert: finalAlert },
    );
  }

  private loadFromDisk(): void {
    if (!this.ledgerFilePath || !this.dataDirPath) return;
    // Fail closed across restarts whenever a prior corrupt send-ledger quarantine has not been acknowledged or failed to move.
    const existingAlert = readCorruptLedgerAlert(this.dataDirPath);
    if (existingAlert && (!existingAlert.acknowledged || existingAlert.quarantineMoved !== true)) {
      const quarantinedPath = path.join(path.dirname(this.ledgerFilePath), existingAlert.quarantinedFile);
      throw Object.assign(
        new Error(
          existingAlert.quarantineMoved !== true
            ? `SendLedger file is corrupt: quarantine move for '${existingAlert.quarantinedFile}' did not complete (${existingAlert.quarantineError ?? existingAlert.reason}). Move or isolate send-ledger.json before acknowledging.`
            : `SendLedger file is corrupt: unacknowledged quarantine '${existingAlert.quarantinedFile}' (${existingAlert.reason}). Inspect and acknowledge the corrupt ledger alert before resuming sends.`,
        ),
        { code: 'LEDGER_CORRUPT', ...(existingAlert.quarantineMoved ? { quarantinedPath } : {}), alert: existingAlert },
      );
    }
    if (!fs.existsSync(this.ledgerFilePath)) {
      if (existingAlert && existingAlert.acknowledged && !existingAlert.unknownsSeeded) {
        this.seedAcknowledgedCorruptUnknowns(existingAlert);
      }
      return;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(this.ledgerFilePath, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.handleCorruptLedger('unreadable', msg);
    }
    if (!raw.trim()) {
      if (existingAlert && existingAlert.acknowledged && !existingAlert.unknownsSeeded) {
        this.seedAcknowledgedCorruptUnknowns(existingAlert);
      }
      return;
    }
    let parsed: Partial<PersistedLedgerSnapshot>;
    try {
      const value = JSON.parse(raw) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Ledger root must be a JSON object.');
      }
      const candidate = value as Partial<PersistedLedgerSnapshot>;
      if (candidate.entries !== undefined && !Array.isArray(candidate.entries)) {
        throw new Error('Ledger entries must be an array.');
      }
      if (
        candidate.scopeEpochs !== undefined
        && (typeof candidate.scopeEpochs !== 'object' || candidate.scopeEpochs === null || Array.isArray(candidate.scopeEpochs))
      ) {
        throw new Error('Ledger scopeEpochs must be an object.');
      }
      parsed = candidate;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.handleCorruptLedger('corrupt', msg, raw);
    }
    if (parsed.scopeEpochs && typeof parsed.scopeEpochs === 'object') {
      for (const [scope, epoch] of Object.entries(parsed.scopeEpochs)) {
        if (typeof epoch === 'number' && Number.isFinite(epoch)) {
          this.scopeEpochs.set(scope, epoch);
          this.issuedEpochs.set(scope, epoch);
        }
      }
    }
    let mutatedOnRecovery = false;
    const now = new Date().toISOString();
    if (Array.isArray(parsed.entries)) {
      for (const item of parsed.entries) {
        if (!item || typeof item !== 'object' || typeof item.operationId !== 'string') continue;
        const wasInFlight = item.phase === 'phase1_submitted' || IN_FLIGHT_RESTART_STATUSES.has(String(item.status));
        if (wasInFlight) {
          mutatedOnRecovery = true;
          this._recoveredUnknownIds.push(item.operationId);
          const reconciled: LedgerEntry = {
            ...item,
            phase: 'terminal',
            status: 'unknown',
            executionEnded: false,
            autoResend: false,
            resourceState: 'release_unconfirmed',
            error: item.error ?? 'Service restarted while turn was in flight; outcome unknown. Never auto-resent.',
            updatedAt: now,
          };
          this.entries.set(reconciled.operationId, reconciled);
        } else {
          const normalized: LedgerEntry = {
            ...item,
            autoResend: typeof item.autoResend === 'boolean' ? item.autoResend : item.status === 'failed_before_submit',
          };
          this.entries.set(normalized.operationId, normalized);
        }
        const curEpoch = this.scopeEpochs.get(item.orderingScope);
        if (typeof item.fencingEpoch === 'number' && (curEpoch === undefined || item.fencingEpoch > curEpoch)) {
          this.scopeEpochs.set(item.orderingScope, item.fencingEpoch);
          this.issuedEpochs.set(item.orderingScope, Math.max(this.issuedEpochs.get(item.orderingScope) ?? 0, item.fencingEpoch));
        }
      }
    }
    if (mutatedOnRecovery) {
      this.persist();
    }
    if (existingAlert && existingAlert.acknowledged && !existingAlert.unknownsSeeded) {
      this.seedAcknowledgedCorruptUnknowns(existingAlert);
    }
  }

  private persist(): void {
    if (!this.ledgerFilePath) return;
    const snapshot: PersistedLedgerSnapshot = {
      version: SEND_LEDGER_VERSION,
      entries: [...this.entries.values()],
      scopeEpochs: Object.fromEntries(this.scopeEpochs.entries()),
    };
    writeFileDurable(this.ledgerFilePath, JSON.stringify(snapshot, null, 2));
  }

  /** Records intent BEFORE any dispatch/submission (Phase 0). Idempotent on identical intent; fails closed on conflict or stale epoch. */
  recordIntent(input: RecordIntentInput): LedgerEntry {
    const activeEpoch = this.scopeEpochs.get(input.orderingScope);
    if (activeEpoch !== undefined && input.fencingEpoch < activeEpoch) {
      throw Object.assign(
        new Error(`Rejected stale fencingEpoch ${input.fencingEpoch} for scope '${input.orderingScope}' (active epoch is ${activeEpoch}).`),
        { code: 'STALE_FENCING_EPOCH' },
      );
    }

    // Refuse starting a brand-new turn if the session still has an unresolved `unknown` turn.
    const existing = this.entries.get(input.operationId);
    const digest = digestIntent(input);
    if (existing) {
      if (existing.intentDigest !== digest) {
        throw Object.assign(
          new Error(`Operation '${input.operationId}' already exists in SendLedger with a different intent.`),
          { code: 'OPERATION_CONFLICT' },
        );
      }
      return existing;
    }

    this.assertNoUnresolvedUnknown(input.sessionId);

    if (activeEpoch === undefined || input.fencingEpoch > activeEpoch) {
      this.scopeEpochs.set(input.orderingScope, input.fencingEpoch);
    }

    const now = new Date().toISOString();
    const entry: LedgerEntry = {
      operationId: input.operationId,
      orderingScope: input.orderingScope,
      sessionId: input.sessionId,
      provider: input.provider,
      fencingEpoch: input.fencingEpoch,
      intentDigest: digest,
      phase: 'phase0_intent',
      status: 'intent',
      executionEnded: false,
      autoResend: false,
      resourceState: 'not_allocated',
      createdAt: now,
      updatedAt: now,
    };
    this.entries.set(input.operationId, entry);
    this.persist();
    return entry;
  }

  /**
   * Synchronous Phase 0 -> Phase 1 authority gate immediately before submission.
   * Once called, Phase 0 fallback is permanently forbidden for this operation.
   */
  beginSubmission(operationId: string, generation: string): LedgerEntry {
    const entry = this.requireEntry(operationId);
    if (entry.phase === 'terminal') {
      throw Object.assign(
        new Error(`Cannot begin submission for terminal operation '${operationId}' (${entry.status}).`),
        { code: 'OPERATION_TERMINAL' },
      );
    }
    if (entry.phase === 'phase1_submitted') {
      if (entry.generation === generation) return entry;
      throw Object.assign(
        new Error(`Operation '${operationId}' already entered Phase 1 under generation '${entry.generation ?? ''}'.`),
        { code: 'PHASE1_ALREADY_SUBMITTED' },
      );
    }
    const updated: LedgerEntry = {
      ...entry,
      generation,
      phase: 'phase1_submitted',
      status: 'submission_begun',
      autoResend: false,
      resourceState: 'held',
      updatedAt: new Date().toISOString(),
    };
    this.entries.set(operationId, updated);
    this.persist();
    return updated;
  }

  /** Marks provider acknowledgement of a Phase 1 turn. */
  markAcknowledged(operationId: string, nativeTurnId: string): LedgerEntry {
    const entry = this.requireEntry(operationId);
    if (entry.phase !== 'phase1_submitted') {
      throw Object.assign(
        new Error(`Cannot acknowledge operation '${operationId}' in phase '${entry.phase}'.`),
        { code: 'INVALID_LEDGER_TRANSITION' },
      );
    }
    const updated: LedgerEntry = {
      ...entry,
      nativeTurnId,
      status: 'acknowledged',
      autoResend: false,
      updatedAt: new Date().toISOString(),
    };
    this.entries.set(operationId, updated);
    this.persist();
    return updated;
  }

  /**
   * Phase 0 failure BEFORE submission (e.g., host unavailable or preflight refusal):
   * no side effects occurred and fallback/retry is permitted.
   */
  markPhase0Failed(operationId: string, error: string): LedgerEntry {
    const entry = this.requireEntry(operationId);
    if (entry.phase !== 'phase0_intent') {
      throw Object.assign(
        new Error(`Phase 0 fallback/failure is FORBIDDEN after operation '${operationId}' entered Phase 1 (${entry.status}).`),
        { code: 'PHASE1_FALLBACK_FORBIDDEN' },
      );
    }
    const updated: LedgerEntry = {
      ...entry,
      phase: 'terminal',
      status: 'failed_before_submit',
      executionEnded: true,
      autoResend: true,
      resourceState: 'resources_released',
      error,
      updatedAt: new Date().toISOString(),
    };
    this.entries.set(operationId, updated);
    this.persist();
    return updated;
  }

  /** Returns true ONLY while in Phase 0 (before submission has begun). */
  canFallback(operationId: string): boolean {
    const entry = this.entries.get(operationId);
    return Boolean(entry && (entry.phase === 'phase0_intent' || entry.status === 'failed_before_submit'));
  }

  /** Throws `PHASE1_FALLBACK_FORBIDDEN` if caller attempts fallback after Phase 1 began. */
  assertFallbackAllowed(operationId: string): void {
    const entry = this.requireEntry(operationId);
    if (entry.phase === 'phase1_submitted' || (entry.phase === 'terminal' && entry.status !== 'failed_before_submit')) {
      throw Object.assign(
        new Error(`Fallback is FORBIDDEN for operation '${operationId}' after Phase 1 submission began (${entry.status}); reconnect and queryOperation or settle conservatively as unknown.`),
        { code: 'PHASE1_FALLBACK_FORBIDDEN' },
      );
    }
  }

  settleTerminal(
    operationId: string,
    outcome: {
      readonly status: 'completed' | 'failed' | 'cancelled' | 'unknown';
      readonly executionEnded: boolean;
      readonly resourceState: TurnResourceState;
      readonly nativeTurnId?: string;
      readonly error?: string;
      readonly signal?: TurnSignal;
      readonly autoResend?: boolean;
    },
  ): LedgerEntry {
    const entry = this.requireEntry(operationId);
    const updated: LedgerEntry = {
      ...entry,
      ...(outcome.nativeTurnId ? { nativeTurnId: outcome.nativeTurnId } : {}),
      phase: 'terminal',
      status: outcome.status,
      executionEnded: outcome.status === 'unknown' ? false : outcome.executionEnded,
      autoResend: outcome.status === 'unknown' ? false : (outcome.autoResend ?? false),
      resourceState: outcome.status === 'unknown' ? 'release_unconfirmed' : outcome.resourceState,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.signal !== undefined ? { signal: outcome.signal } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.entries.set(operationId, updated);
    this.persist();
    return updated;
  }

  /**
   * Conservative host reconciliation:
   * - Phase 0 + `not_received`: safe to retry before submission.
   * - Phase 1 + `running`/`starting`: reattach without resending.
   * - Phase 1 + terminal host proof: adopt exact terminal outcome.
   * - Phase 1 + `unknown`/`unreachable`/`not_received` (post-submission ambiguity): mark `unknown`, NEVER auto-resend.
   */
  reconcileWithHost(operationId: string, probe: HostProbeOutcome): ReconcileDecision {
    const entry = this.requireEntry(operationId);
    if (entry.phase === 'terminal') {
      return {
        operationId,
        action: 'none',
        autoResendAllowed: false,
        entry,
      };
    }

    if (entry.phase === 'phase0_intent' && probe.status === 'not_received') {
      const settled = this.markPhase0Failed(operationId, probe.error ?? 'Host never received Phase 0 intent.');
      return {
        operationId,
        action: 'retry_phase0',
        autoResendAllowed: true,
        entry: settled,
      };
    }

    if (probe.status === 'starting' || probe.status === 'running') {
      return {
        operationId,
        action: 'reattach',
        autoResendAllowed: false,
        entry,
      };
    }

    if (probe.status === 'completed') {
      const settled = this.settleTerminal(operationId, {
        status: 'completed',
        executionEnded: probe.executionEnded ?? true,
        resourceState: probe.resourceState ?? 'release_unconfirmed',
        nativeTurnId: probe.nativeTurnId,
      });
      return { operationId, action: 'settled_completed', autoResendAllowed: false, entry: settled };
    }

    if (probe.status === 'failed') {
      const settled = this.settleTerminal(operationId, {
        status: 'failed',
        executionEnded: probe.executionEnded ?? true,
        resourceState: probe.resourceState ?? 'release_unconfirmed',
        nativeTurnId: probe.nativeTurnId,
        error: probe.error ?? 'Host operation failed.',
        signal: probe.signal,
      });
      return { operationId, action: 'settled_failed', autoResendAllowed: false, entry: settled };
    }

    if (probe.status === 'stopped') {
      const settled = this.settleTerminal(operationId, {
        status: 'cancelled',
        executionEnded: probe.executionEnded ?? true,
        resourceState: probe.resourceState ?? 'release_unconfirmed',
        nativeTurnId: probe.nativeTurnId,
        error: probe.error ?? 'Host operation stopped.',
      });
      return { operationId, action: 'settled_cancelled', autoResendAllowed: false, entry: settled };
    }

    // `unknown`, `unreachable`, or Phase 1 `not_received` -> conservative `unknown` (NEVER auto-resend).
    const settled = this.settleTerminal(operationId, {
      status: 'unknown',
      executionEnded: false,
      autoResend: false,
      resourceState: 'release_unconfirmed',
      error: probe.error ?? `Conservative reconciliation: host probe returned '${probe.status}' after Phase 1 submission.`,
      signal: probe.signal,
    });
    return {
      operationId,
      action: 'marked_unknown',
      autoResendAllowed: false,
      entry: settled,
    };
  }

  /** Explicitly resolves an `unknown` turn after user attestation or provider observation, unblocking future sends. */
  resolveUnknown(
    operationId: string,
    resolution: { readonly source: 'provider' | 'user'; readonly verdict: string; readonly finalStatus?: 'completed' | 'failed' | 'cancelled' },
  ): LedgerEntry {
    const entry = this.requireEntry(operationId);
    if (entry.status !== 'unknown') {
      throw Object.assign(
        new Error(`Operation '${operationId}' is not in 'unknown' state (${entry.status}).`),
        { code: 'NOT_UNKNOWN' },
      );
    }
    const now = new Date().toISOString();
    const updated: LedgerEntry = {
      ...entry,
      status: resolution.finalStatus ?? 'failed',
      // Settling an unknown turn NEVER authorizes automatic resend under either verdict ("did not run" or "it ran").
      autoResend: false,
      resolution: { source: resolution.source, verdict: resolution.verdict, at: now },
      updatedAt: now,
    };
    this.entries.set(operationId, updated);
    this.persist();
    return updated;
  }

  /** Throws `UNRESOLVED_UNKNOWN_TURN` if the session has any unresolved `unknown` turn (forbids silent auto-resend). */
  assertNoUnresolvedUnknown(sessionId: string): void {
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId && entry.status === 'unknown') {
        throw Object.assign(
          new Error(`Session '${sessionId}' has unresolved unknown operation '${entry.operationId}'; refusing automatic resend.`),
          { code: 'UNRESOLVED_UNKNOWN_TURN', operationId: entry.operationId },
        );
      }
    }
  }

  get(operationId: string): LedgerEntry | undefined {
    return this.entries.get(operationId);
  }

  listAll(): readonly LedgerEntry[] {
    return [...this.entries.values()];
  }

  listForSession(sessionId: string): readonly LedgerEntry[] {
    return [...this.entries.values()].filter((e) => e.sessionId === sessionId);
  }

  listUnknown(): readonly LedgerEntry[] {
    return [...this.entries.values()].filter((e) => e.status === 'unknown');
  }

  listUnknownForSession(sessionId: string): readonly LedgerEntry[] {
    return [...this.entries.values()].filter((e) => e.sessionId === sessionId && e.status === 'unknown');
  }

  activeEpoch(orderingScope: string): number | undefined {
    return this.scopeEpochs.get(orderingScope);
  }

  /** Highest persisted or issued fencing epoch for `orderingScope` (0 if none recorded yet). */
  getHighestEpoch(orderingScope: string): number {
    return Math.max(this.scopeEpochs.get(orderingScope) ?? 0, this.issuedEpochs.get(orderingScope) ?? 0);
  }

  /** Allocates the next strictly greater fencing epoch seeded from the durable on-disk ledger. */
  nextEpoch(orderingScope: string): number {
    const next = this.getHighestEpoch(orderingScope) + 1;
    this.issuedEpochs.set(orderingScope, next);
    return next;
  }

  private requireEntry(operationId: string): LedgerEntry {
    const entry = this.entries.get(operationId);
    if (!entry) {
      throw Object.assign(
        new Error(`Unknown operation '${operationId}' in SendLedger.`),
        { code: 'OPERATION_NOT_FOUND' },
      );
    }
    return entry;
  }
}
