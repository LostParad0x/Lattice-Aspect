import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../agents/redact.js';
import { protectOwnerOnlyWindowsDir } from './host-descriptor.js';
import {
  RuntimeJournalEventSchema,
  RuntimeOperationMetaSchema,
  type RuntimeEventType,
  type RuntimeJournalEvent,
  type RuntimeOperationMeta,
} from './protocol.js';

/** Default retention for settled terminal operations (`completed`, `failed`, `stopped`) in `runtime-journal/`. */
export const DEFAULT_JOURNAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function ensureOwnerOnlyJournalDir(dir: string): void {
  const resolved = path.resolve(dir);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    protectOwnerOnlyWindowsDir(resolved);
  } else {
    try { fs.chmodSync(resolved, 0o700); } catch { /* best effort */ }
  }
}

function safeFileStem(operationId: string): string {
  const clean = operationId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  const hash = crypto.createHash('sha256').update(operationId).digest('hex').slice(0, 12);
  return `${clean || 'op'}-${hash}`;
}

function redactPayload(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactPayload);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactPayload(v);
    }
    return out;
  }
  return value;
}

function writeAtomicJson(filePath: string, data: unknown): void {
  ensureOwnerOnlyJournalDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, text, undefined, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
  }
}

/**
 * Durable per-operation append-only NDJSON event journal + atomic operation metadata & fencing epoch store.
 * The journal directory is owner-only (`icacls` `(OI)(CI)F` on Windows, `0o700` on POSIX) and every appended
 * event is secret-redacted and fsynced before returning so reconnect replay never loses acknowledged events.
 */
export class RuntimeEventJournal {
  private readonly dir: string;
  private readonly seqCounters = new Map<string, number>();

  constructor(journalDir: string) {
    this.dir = path.resolve(journalDir);
    ensureOwnerOnlyJournalDir(this.dir);
  }

  private eventsFile(operationId: string): string {
    return path.join(this.dir, `${safeFileStem(operationId)}.events.ndjson`);
  }

  private metaFile(operationId: string): string {
    return path.join(this.dir, `${safeFileStem(operationId)}.meta.json`);
  }

  private epochsFile(): string {
    return path.join(this.dir, 'fencing-epochs.json');
  }

  private fencedScopesFile(): string {
    return path.join(this.dir, 'fenced-scopes.json');
  }

  loadScopeEpochs(): Map<string, number> {
    const file = this.epochsFile();
    const map = new Map<string, number>();
    if (!fs.existsSync(file)) return map;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      for (const [scope, epoch] of Object.entries(parsed)) {
        if (typeof epoch === 'number' && Number.isInteger(epoch) && epoch >= 0) {
          map.set(scope, epoch);
        }
      }
    } catch {
      // Corrupt or unreadable epoch cache starts empty and recovers from operation meta files.
    }
    return map;
  }

  saveScopeEpochs(epochs: ReadonlyMap<string, number>): void {
    const obj: Record<string, number> = {};
    for (const [k, v] of epochs) obj[k] = v;
    writeAtomicJson(this.epochsFile(), obj);
  }

  loadQuarantinedScopes(): {
    readonly scopes: Map<
      string,
      {
        readonly blockedEpoch: number;
        readonly reason: string;
        readonly unconfirmedDescendants?: boolean;
        readonly persistedAcrossRestart?: boolean;
      }
    >;
    readonly corrupt: boolean;
    readonly corruptReason?: string;
  } {
    const file = this.fencedScopesFile();
    const scopes = new Map<
      string,
      {
        readonly blockedEpoch: number;
        readonly reason: string;
        readonly unconfirmedDescendants?: boolean;
        readonly persistedAcrossRestart?: boolean;
      }
    >();
    if (!fs.existsSync(file)) return { scopes, corrupt: false };
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { scopes, corrupt: true, corruptReason: 'fenced-scopes.json root is not a JSON object.' };
      }
      let malformed = false;
      for (const [scope, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)) {
          malformed = true;
          continue;
        }
        const rec = val as Record<string, unknown>;
        if (typeof rec.blockedEpoch === 'number' && Number.isInteger(rec.blockedEpoch) && typeof rec.reason === 'string') {
          scopes.set(scope, {
            blockedEpoch: rec.blockedEpoch,
            reason: rec.reason,
            ...(typeof rec.unconfirmedDescendants === 'boolean' ? { unconfirmedDescendants: rec.unconfirmedDescendants } : {}),
            persistedAcrossRestart: true,
          });
        } else {
          malformed = true;
        }
      }
      if (malformed) {
        return { scopes, corrupt: true, corruptReason: 'fenced-scopes.json contains malformed quarantine entries.' };
      }
      return { scopes, corrupt: false };
    } catch (err) {
      // T5: Fail closed on unreadable or corrupt quarantine file (never silently drop quarantines).
      return {
        scopes,
        corrupt: true,
        corruptReason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  saveQuarantinedScopes(
    scopes: ReadonlyMap<string, { readonly blockedEpoch: number; readonly reason: string; readonly unconfirmedDescendants?: boolean }>,
  ): void {
    const obj: Record<string, { blockedEpoch: number; reason: string; unconfirmedDescendants?: boolean }> = {};
    for (const [k, v] of scopes) {
      obj[k] = {
        blockedEpoch: v.blockedEpoch,
        reason: v.reason,
        ...(v.unconfirmedDescendants !== undefined ? { unconfirmedDescendants: v.unconfirmedDescendants } : {}),
      };
    }
    writeAtomicJson(this.fencedScopesFile(), obj);
  }

  private repairTrailingPartialLine(file: string): void {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return;
    }
    if (st.size === 0) return;
    const raw = fs.readFileSync(file);
    if (raw[raw.length - 1] === 0x0a) return;
    // File ends with a crash-truncated partial line (no trailing LF): truncate back to the last complete line
    // and fsync so the next append starts cleanly on a new line instead of gluing onto the corrupt fragment.
    const lastLf = raw.lastIndexOf(0x0a);
    const keepLen = lastLf >= 0 ? lastLf + 1 : 0;
    const fd = fs.openSync(file, 'r+');
    try {
      fs.ftruncateSync(fd, keepLen);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  appendEvent(operationId: string, type: RuntimeEventType, payload: unknown): RuntimeJournalEvent {
    const file = this.eventsFile(operationId);
    ensureOwnerOnlyJournalDir(this.dir);
    this.repairTrailingPartialLine(file);
    let prevSeq = this.seqCounters.get(operationId);
    if (prevSeq === undefined) {
      const existing = this.replayFrom(operationId, 0);
      prevSeq = existing.length > 0 ? existing[existing.length - 1]!.seq : 0;
    }
    const seq = prevSeq + 1;
    const event: RuntimeJournalEvent = {
      operationId,
      seq,
      at: new Date().toISOString(),
      type,
      payload: redactPayload(payload),
    };
    const line = `${JSON.stringify(event)}\n`;
    const fd = fs.openSync(file, 'a', 0o600);
    try {
      fs.writeSync(fd, line, undefined, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.seqCounters.set(operationId, seq);
    return event;
  }

  hasEventJournal(operationId: string): boolean {
    return fs.existsSync(this.eventsFile(operationId));
  }

  replayFrom(operationId: string, afterSeq = 0): RuntimeJournalEvent[] {
    const file = this.eventsFile(operationId);
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.split(/\r?\n/);
    const out: RuntimeJournalEvent[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Tolerate a truncated trailing line after an abrupt crash; stop reading further.
        if (i === lines.length - 1 || lines.slice(i + 1).every((l) => !l.trim())) break;
        continue;
      }
      const res = RuntimeJournalEventSchema.safeParse(parsed);
      if (res.success && res.data.operationId === operationId && res.data.seq > afterSeq) {
        out.push(res.data);
      }
    }
    return out;
  }

  writeMeta(meta: RuntimeOperationMeta): void {
    const safeMeta: RuntimeOperationMeta = {
      ...meta,
      ...(meta.error ? { error: redactSecrets(meta.error) } : {}),
      ...(meta.resultPayload !== undefined ? { resultPayload: redactPayload(meta.resultPayload) } : {}),
    };
    writeAtomicJson(this.metaFile(meta.operationId), safeMeta);
  }

  readMetaStrict(
    operationId: string,
  ): { readonly state: 'ok'; readonly meta: RuntimeOperationMeta } | { readonly state: 'missing' } | { readonly state: 'corrupt'; readonly detail: string } {
    const file = this.metaFile(operationId);
    let rawText: string;
    try {
      rawText = fs.readFileSync(file, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { state: 'missing' };
      return { state: 'corrupt', detail: `Operation metadata unreadable (${code ?? 'I/O error'}).` };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return { state: 'corrupt', detail: 'Operation metadata contains invalid JSON.' };
    }
    const parsed = RuntimeOperationMetaSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return { state: 'corrupt', detail: `Operation metadata failed schema validation: ${parsed.error.issues[0]?.message ?? 'invalid'}` };
    }
    return { state: 'ok', meta: parsed.data };
  }

  readMeta(operationId: string): RuntimeOperationMeta | undefined {
    const res = this.readMetaStrict(operationId);
    return res.state === 'ok' ? res.meta : undefined;
  }

  listAllMeta(): RuntimeOperationMeta[] {
    if (!fs.existsSync(this.dir)) return [];
    const out: RuntimeOperationMeta[] = [];
    for (const name of fs.readdirSync(this.dir)) {
      if (!name.endsWith('.meta.json')) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'));
        const parsed = RuntimeOperationMetaSchema.safeParse(raw);
        if (parsed.success) out.push(parsed.data);
      } catch {
        // skip unreadable meta
      }
    }
    return out;
  }

  /**
   * Summarizes durable journal state without leaking operation payloads, secrets, or paths:
   * counts valid operations, persisted `unknown` operations, corrupt `.meta.json` files,
   * and orphan `.events.ndjson` files lacking valid metadata (all of which surface conservatively as `uncertain`).
   */
  summarizeHealth(): {
    readonly knownOperationCount: number;
    readonly unknownCount: number;
    readonly corruptMetaCount: number;
    readonly orphanJournalCount: number;
  } {
    if (!fs.existsSync(this.dir)) {
      return { knownOperationCount: 0, unknownCount: 0, corruptMetaCount: 0, orphanJournalCount: 0 };
    }
    const entries = fs.readdirSync(this.dir);
    const metaStems = new Set<string>();
    let knownOperationCount = 0;
    let unknownCount = 0;
    let corruptMetaCount = 0;
    for (const name of entries) {
      if (!name.endsWith('.meta.json')) continue;
      const stem = name.slice(0, -'.meta.json'.length);
      metaStems.add(stem);
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'));
        const parsed = RuntimeOperationMetaSchema.safeParse(raw);
        if (parsed.success) {
          knownOperationCount += 1;
          if (parsed.data.status === 'unknown') unknownCount += 1;
        } else {
          corruptMetaCount += 1;
          knownOperationCount += 1;
        }
      } catch {
        corruptMetaCount += 1;
        knownOperationCount += 1;
      }
    }
    let orphanJournalCount = 0;
    for (const name of entries) {
      if (!name.endsWith('.events.ndjson')) continue;
      const stem = name.slice(0, -'.events.ndjson'.length);
      if (!metaStems.has(stem)) {
        orphanJournalCount += 1;
        knownOperationCount += 1;
      }
    }
    return {
      knownOperationCount,
      unknownCount: unknownCount + corruptMetaCount + orphanJournalCount,
      corruptMetaCount,
      orphanJournalCount,
    };
  }

  /**
   * Prunes settled terminal operation records (`completed`, `failed`, `stopped`) older than `maxAgeMs`
   * (default 7 days). Never removes active (`starting`, `running`), `unknown`, corrupt `.meta.json`,
   * orphan `.events.ndjson`, `fencing-epochs.json`, or `fenced-scopes.json`.
   */
  pruneCompletedOperations(maxAgeMs = DEFAULT_JOURNAL_MAX_AGE_MS, nowMs = Date.now()): number {
    if (!fs.existsSync(this.dir)) return 0;
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of entries) {
      if (!name.endsWith('.meta.json')) continue;
      const metaPath = path.join(this.dir, name);
      try {
        const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const parsed = RuntimeOperationMetaSchema.safeParse(raw);
        if (!parsed.success) continue;
        const status = parsed.data.status;
        if (status !== 'completed' && status !== 'failed' && status !== 'stopped') continue;
        const ts = Date.parse(parsed.data.updatedAt);
        if (!Number.isFinite(ts) || nowMs - ts <= maxAgeMs) continue;
        const stem = name.slice(0, -'.meta.json'.length);
        const eventsPath = path.join(this.dir, `${stem}.events.ndjson`);
        fs.rmSync(metaPath, { force: true });
        fs.rmSync(eventsPath, { force: true });
        this.seqCounters.delete(parsed.data.operationId);
        removed += 1;
      } catch {
        // Leave corrupt or inaccessible files untouched for conservative accounting.
      }
    }
    return removed;
  }
}
