import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { coded } from '../lib/http.js';
import { redactSecrets } from '../agents/redact.js';
import { ESSENTIALS_PARTS, type EssentialsPart } from '../../shared/vault-areas.js';
import { AUDIT_LIMITS, CONNECTION_LEVELS, GRANT_LEVELS, PRINCIPAL_KINDS, TRUST_IDS, VAULT_ACTIONS, type AccessApproval, type AccessOutcome, type AccessVia, type ConnectionAccessRecord, type ConnectionBasis, type ConnectionLevel, type DecisionBasis, type GrantLevel, type PrincipalRef, type VaultAccessRecord, type VaultAction } from '../../shared/trust.js';

/**
 * The record of vault reads and writes (upgrade plan 1.0, 2026-11-10; shared/trust.ts, docs/TRUST-MODEL.md): who asked,
 * on whose behalf, which scope was used, what matched, whether approval was needed, and the outcome. It lives in the
 * app's own state, data/trust/audit/, never in the vault: the vault holds knowledge, and a note about who read a note
 * would itself be something an agent could read.
 *
 * Append-only: a record is written once, as one line, and no line is ever changed. The file being written
 * (vault-access.jsonl) is closed and a new one begun when it reaches its size, its count of records or its age; a closed
 * file is named for its newest record and is only ever removed, the oldest first, when there are more than the limit or
 * that newest record is older than the limit (looked at when a file is closed, at start, and at most a day later while
 * the record is being written). So the record holds at most (files + 1) x fileBytes and reaches back at most
 * maxAgeDays + activeDays.
 *
 * What a record never holds: a note's text beyond one short excerpt (AUDIT_EXCERPT_CHARS), an absolute path (paths are
 * relative to the vault), a credential (every free text passes the app's redactor before it is cut), a principal's own
 * choice of name. Every field is bounded here, whatever the caller passed.
 *
 * A read that cannot be recorded does not happen: `append` throws, and its caller hands nothing over.
 */
export type AuditLimits = { [K in keyof typeof AUDIT_LIMITS]: number };

/** What a caller states about one access. The store bounds and cleans every field before it writes. */
export interface AccessEntry {
  asked: PrincipalRef;
  onBehalfOf?: PrincipalRef;
  for: PrincipalRef & { runtime?: string; network?: boolean };
  action: VaultAction;
  via: { kind: AccessVia; tool?: string; ref?: string };
  scope: { basis: DecisionBasis | 'none'; grantId?: string; level?: GrantLevel };
  matched: { area: VaultAccessRecord['matched']['area']; part?: EssentialsPart; project?: string; paths: string[]; count?: number; version?: string; bytes?: number; truncated?: boolean; query?: string; excerpt?: string };
  approval: AccessApproval;
  outcome: AccessOutcome;
  code?: string;
  reason?: string;
}

/** What a caller states about one connection decision (upgrade plan 4b.5). asked: who asked, when not the one it was for. */
export interface ConnectionEntry {
  asked?: PrincipalRef;
  for: PrincipalRef & { runtime?: string };
  action: 'hand' | 'read' | 'act';
  via: { kind: 'turn' | 'gateway'; tool?: string; ref?: string };
  connections: Array<{ id: string; level: ConnectionLevel; basis: ConnectionBasis; tools?: string[] }>;
  outcome: AccessOutcome;
  code?: string;
  reason?: string;
}
const CONNECTION_BASES: readonly ConnectionBasis[] = ['owner', 'own-permissions', 'owner-level', 'key', 'none'];

/** The file being written and the closed ones of a record named `name`: vault-access, or connection-refusals (4b.5). */
const activeOf = (name: string) => `${name}.jsonl`;
const closedOf = (name: string) => new RegExp(`^${name}\\.(\\d{8}T\\d{9}Z)(?:-\\d+)?\\.jsonl$`);
const RECORD_NAME = /^[a-z][a-z-]{0,40}$/;
const DAY = 86_400_000;
const BASES: ReadonlyArray<DecisionBasis | 'none'> = ['owner', 'default', 'user-selection', 'grant', 'trusted', 'none'];
const APPROVALS: readonly AccessApproval[] = ['not-needed', 'user-selection', 'grant', 'needed', 'not-possible'];
const OUTCOMES: readonly AccessOutcome[] = ['allowed', 'denied', 'error'];
const VIAS: readonly AccessVia[] = ['context-packet', 'tool', 'gateway', 'page', 'turn'];
const AREAS: ReadonlyArray<VaultAccessRecord['matched']['area']> = ['essentials', 'project', 'other', 'invalid', 'mixed'];

/**
 * Free text as the record keeps it: credentials redacted and absolute paths taken out before it is cut, no control
 * characters, one line. A path in the record is relative to the vault; a drive, share or home path is not kept, since
 * it names the PC's user and folders and an error message can carry one.
 */
function text(value: unknown, max: number): string {
  const raw = typeof value === 'string' ? value : '';
  return redactSecrets(raw.slice(0, Math.max(max * 4, 2000)))
    .replace(/[A-Za-z]:[\\/][^\s'"<>|]*/g, '[path]')
    .replace(/\\\\[^\s'"<>|]+/g, '[path]')
    .replace(/(^|[\s'"(=])(?:\/\/|~[\\/]|\/(?:home|Users|root|etc|var|tmp)\/)[^\s'"<>]*/g, '$1[path]')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
const ident = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/[^A-Za-z0-9_.:@-]/g, '').slice(0, max) : '');
/** A connection's id as the record keeps it (4b.5): the characters ids use, and the spaces a skill's name may have. */
const connectionIdent = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/[^A-Za-z0-9_.:@ -]/g, '').replace(/ +/g, ' ').trim().slice(0, max) : '');
/** A principal as the record names it. One of no known kind is a mistake in the caller: nothing is written for it. */
function ref(value: unknown, max: number): PrincipalRef {
  const v = value as { kind?: unknown; id?: unknown } | null;
  const kind = PRINCIPAL_KINDS.find((k) => k === v?.kind);
  if (!kind) throw new Error('a record must say who asked and for whom');
  const id = ident(v?.id, max);
  return kind === 'user' || !id ? { kind } : { kind, id };
}
/** Why a record could not be written, in words (review of 4b.5: a bare errno code, "(EISDIR)", said nothing to the owner). */
const FAILURE_WORDS: Record<string, string> = {
  EISDIR: 'a folder stands where its file should be', EEXIST: 'a file stands where its folder should be', ENOTDIR: 'a file stands where its folder should be',
  EBUSY: 'another program has its file open', EPERM: 'Windows refused to change its file. Another program may have it open', EACCES: 'Windows refused access to its file',
  ENOSPC: 'the disk is full', EROFS: 'its drive is read-only', EMFILE: 'too many files are open', ENOENT: 'its folder could not be made',
};
export function writeFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code && Object.hasOwn(FAILURE_WORDS, code) ? FAILURE_WORDS[code]! : code ? `the system reported ${code}` : (error as Error | undefined)?.message || 'an unknown error';
}
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:.]/g, '');
const stampMs = (s: string) => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}.${s.slice(15, 18)}Z`);

export class VaultAudit {
  readonly dir: string;
  readonly file: string;
  readonly limits: AuditLimits;
  /** The record's name: its files are <name>.jsonl and <name>.<newest record>.jsonl in data/trust/audit. */
  readonly name: string;
  private readonly activeName: string;
  private readonly closedName: RegExp;
  private readonly now: () => number;
  /** The file being written, as last counted: its records, its size and when its first and newest records were made. */
  private active?: { records: number; bytes: number; firstAt?: number; lastAt?: number };
  private prunedAt = 0;

  /** opts.name: another record beside the vault's in the same folder, with files and bounds of its own (4b.5: the refused
   * calls of assistants, so an assistant that keeps calling cannot push the vault's records out of their window). */
  constructor(dataDir: string, opts: { now?: () => number; limits?: Partial<AuditLimits>; name?: string } = {}) {
    this.name = opts.name ?? 'vault-access';
    if (!RECORD_NAME.test(this.name)) throw new Error(`Not a record name: ${this.name}`);
    this.activeName = activeOf(this.name); this.closedName = closedOf(this.name);
    this.dir = path.join(dataDir, 'trust', 'audit');
    this.file = path.join(this.dir, this.activeName);
    this.limits = { ...AUDIT_LIMITS, ...opts.limits };
    this.now = opts.now ?? Date.now;
    // what is past its age goes at start too, so an app that writes nothing for months does not keep it
    try { this.tidy(this.now()); } catch { /* looked at again at the next write */ }
  }

  /** Closes the open file when its first record is past its age, and removes closed files past the limits. Creates nothing. */
  private tidy(now: number): void {
    const a = this.counted();
    if (a.records > 0 && a.firstAt !== undefined && now - a.firstAt > this.limits.activeDays * DAY) this.rotate(now);
    else this.prune(now);
  }

  /** One record from what the caller stated, every field bounded and cleaned. */
  private record(e: AccessEntry, at: number): VaultAccessRecord {
    const L = this.limits, m = e.matched ?? { area: 'invalid', paths: [] };
    const paths = (Array.isArray(m.paths) ? m.paths : []).slice(0, L.paths).map((p) => text(String(p).replace(/\\/g, '/'), L.pathChars)).filter(Boolean);
    const count = Number.isSafeInteger(m.count) && m.count! >= paths.length ? m.count! : paths.length;
    const forRef = ref(e.for, L.refChars), runtime = ident(e.for?.runtime, 24), onBehalfOf = e.onBehalfOf ? ref(e.onBehalfOf, L.refChars) : undefined;
    const tool = typeof e.via?.tool === 'string' && TRUST_IDS.tool.test(e.via.tool) ? e.via.tool : undefined, viaRef = ident(e.via?.ref, L.refChars);
    const grantId = typeof e.scope?.grantId === 'string' && TRUST_IDS.grant.test(e.scope.grantId) ? e.scope.grantId : undefined, level = GRANT_LEVELS.find((l) => l === e.scope?.level);
    const project = text(m.project, 120), query = text(m.query, L.queryChars), excerpt = text(m.excerpt, L.excerptChars), reason = text(e.reason, L.reasonChars), code = ident(e.code, 40);
    return {
      v: 1, id: `va_${at.toString(36)}${randomBytes(6).toString('hex')}`, at: new Date(at).toISOString(),
      asked: ref(e.asked, L.refChars), ...(onBehalfOf ? { onBehalfOf } : {}),
      for: { ...forRef, ...(runtime ? { runtime } : {}), ...(typeof e.for?.network === 'boolean' ? { network: e.for.network } : {}) },
      action: VAULT_ACTIONS.find((a) => a === e.action) ?? 'read',
      via: { kind: VIAS.find((k) => k === e.via?.kind) ?? 'tool', ...(tool ? { tool } : {}), ...(viaRef ? { ref: viaRef } : {}) },
      scope: { basis: BASES.find((b) => b === e.scope?.basis) ?? 'none', ...(grantId ? { grantId } : {}), ...(level ? { level } : {}) },
      matched: {
        area: AREAS.find((a) => a === m.area) ?? 'invalid', ...(ESSENTIALS_PARTS.includes(m.part as EssentialsPart) ? { part: m.part } : {}), ...(project ? { project } : {}), paths, count,
        ...(typeof m.version === 'string' && /^[a-f0-9]{64}$/.test(m.version) ? { version: m.version } : {}), ...(Number.isSafeInteger(m.bytes) && m.bytes! >= 0 ? { bytes: m.bytes } : {}), ...(m.truncated === true ? { truncated: true } : {}),
        ...(query ? { query } : {}), ...(excerpt ? { excerpt } : {}),
      },
      approval: APPROVALS.find((a) => a === e.approval) ?? 'needed',
      // an outcome that cannot be read is never recorded as allowed
      outcome: OUTCOMES.find((o) => o === e.outcome) ?? 'error',
      ...(code ? { code } : {}), ...(reason ? { reason } : {}),
    };
  }

  /** The record as one line within the line limit: paths go first (their count stays), then the free text. */
  private line(r: VaultAccessRecord): string {
    const fits = () => Buffer.byteLength(JSON.stringify(r)) <= this.limits.lineBytes;
    while (!fits() && r.matched.paths.length > 1) r.matched.paths.pop();
    for (const drop of [() => delete r.matched.excerpt, () => delete r.matched.query, () => delete r.reason, () => { r.matched.paths = []; }, () => delete r.matched.project]) if (!fits()) drop();
    return JSON.stringify(r);
  }

  private counted(): { records: number; bytes: number; firstAt?: number; lastAt?: number } {
    if (this.active) return this.active;
    let raw = '';
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch { raw = ''; }
    const lines = raw.split('\n').filter(Boolean);
    // a torn line is skipped: the first and the newest record that can be read say how old the file is
    const when = (l: string): number | undefined => { try { const at = Date.parse((JSON.parse(l) as { at?: string }).at ?? ''); return Number.isFinite(at) ? at : undefined; } catch { return undefined; } };
    let firstAt: number | undefined, lastAt: number | undefined;
    for (let i = 0; i < lines.length && firstAt === undefined; i++) firstAt = when(lines[i]!);
    for (let i = lines.length - 1; i >= 0 && lastAt === undefined; i--) lastAt = when(lines[i]!);
    return (this.active = { records: lines.length, bytes: Buffer.byteLength(raw), ...(firstAt !== undefined ? { firstAt } : {}), ...(lastAt !== undefined ? { lastAt } : {}) });
  }

  private closed(): Array<{ name: string; at: number }> {
    let names: string[] = [];
    try { names = fs.readdirSync(this.dir); } catch { names = []; }
    return names.map((name) => ({ name, m: this.closedName.exec(name) })).filter((x) => x.m).map((x) => ({ name: x.name, at: stampMs(x.m![1]!) })).sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
  }

  /** Closes the file being written under the time of its newest record, then removes closed files past the limits. */
  private rotate(now: number): void {
    if (fs.existsSync(this.file)) {
      const newest = stamp(this.counted().lastAt ?? now);
      let target = path.join(this.dir, `${this.name}.${newest}.jsonl`);
      for (let n = 1; fs.existsSync(target); n++) target = path.join(this.dir, `${this.name}.${newest}-${n}.jsonl`);
      fs.renameSync(this.file, target);
    }
    this.active = { records: 0, bytes: 0 };
    this.prune(now);
  }

  /** Closed files beyond the count, or whose newest record is older than the age limit, are removed, oldest first. */
  private prune(now: number): void {
    this.prunedAt = now;
    this.closed().forEach((f, i) => {
      if (i >= this.limits.files || now - f.at > this.limits.maxAgeDays * DAY) { try { fs.rmSync(path.join(this.dir, f.name), { force: true }); } catch { /* tried again at the next rotation */ } }
    });
  }

  /** Writes one record and returns it. Throws when it cannot be written: the caller then hands nothing over. */
  append(entry: AccessEntry): VaultAccessRecord {
    const now = this.now();
    try {
      const record = this.record(entry, now);
      this.write(`${this.line(record)}\n`, now);
      return record;
    } catch (error) {
      this.active = undefined;
      throw coded(`The record of vault access (trust/audit in Lattice Aspect's data folder) could not be written (${writeFailure(error)}), so nothing was handed over.`, 'UNAVAILABLE');
    }
  }

  /**
   * Writes one record of a connection decision (upgrade plan 4b.5; shared/trust.ts ConnectionAccessRecord) to this record's
   * files, under its bounds, and returns it: a turn's hand-over to the vault's record (written only when it changes), an
   * assistant's refused call to a record of its own (TrustService.refusalRecord). Every field is bounded here: at most 40
   * connections, each id cleaned to the characters ids use, at most 50 tool names each, the reason through the redactor.
   * Throws when it cannot be written: the caller then hands nothing over.
   */
  appendConnection(entry: ConnectionEntry): ConnectionAccessRecord {
    const now = this.now();
    try {
      const L = this.limits, asker = entry.asked ? ref(entry.asked, L.refChars) : undefined, forRef = ref(entry.for, L.refChars), runtime = ident(entry.for?.runtime, 24);
      const tool = typeof entry.via?.tool === 'string' && TRUST_IDS.tool.test(entry.via.tool) ? entry.via.tool : undefined, viaRef = ident(entry.via?.ref, L.refChars);
      const connections = (Array.isArray(entry.connections) ? entry.connections : []).slice(0, 40).map((c) => {
        const tools = (Array.isArray(c?.tools) ? c.tools : []).slice(0, 50).map((t) => ident(t, 128)).filter(Boolean);
        return { id: connectionIdent(c?.id, 200), level: CONNECTION_LEVELS.find((l) => l === c?.level) ?? 'off', basis: CONNECTION_BASES.find((b) => b === c?.basis) ?? 'none', ...(tools.length ? { tools } : {}) };
      }).filter((c) => c.id);
      const reason = text(entry.reason, L.reasonChars), code = ident(entry.code, 40);
      const record: ConnectionAccessRecord = {
        v: 1, kind: 'connection', id: `ca_${now.toString(36)}${randomBytes(6).toString('hex')}`, at: new Date(now).toISOString(),
        asked: asker ?? forRef, for: { ...forRef, ...(runtime ? { runtime } : {}) },
        action: entry.action === 'read' || entry.action === 'act' ? entry.action : 'hand',
        via: { kind: entry.via?.kind === 'gateway' ? 'gateway' : 'turn', ...(tool ? { tool } : {}), ...(viaRef ? { ref: viaRef } : {}) },
        connections,
        // an outcome that cannot be read is never recorded as allowed
        outcome: OUTCOMES.find((o) => o === entry.outcome) ?? 'error',
        ...(code ? { code } : {}), ...(reason ? { reason } : {}),
      };
      // within the line limit: tool lists go first, then the reason
      const fits = () => Buffer.byteLength(JSON.stringify(record)) <= L.lineBytes;
      for (const c of record.connections) if (!fits()) delete c.tools;
      while (!fits() && record.connections.length > 1) record.connections.pop();
      if (!fits()) delete record.reason;
      this.write(`${JSON.stringify(record)}\n`, now);
      return record;
    } catch (error) {
      this.active = undefined;
      throw coded(`The record of what each agent may use (trust/audit in Lattice Aspect's data folder) could not be written (${writeFailure(error)}), so nothing was handed over.`, 'UNAVAILABLE');
    }
  }

  /** One line onto the file being written, closing it first when it is full or old. */
  private write(line: string, now: number): void {
    const bytes = Buffer.byteLength(line);
    fs.mkdirSync(this.dir, { recursive: true });
    const a = this.counted();
    if (a.records > 0 && (a.bytes + bytes > this.limits.fileBytes || a.records >= this.limits.fileRecords || (a.firstAt !== undefined && now - a.firstAt > this.limits.activeDays * DAY))) this.rotate(now);
    // closed files age out at a rotation, at start, and at most a day later while the record is being written
    else if (now - this.prunedAt > DAY) this.prune(now);
    const fd = fs.openSync(this.file, 'a');
    try { fs.writeSync(fd, line); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const after = this.counted();
    this.active = { records: after.records + 1, bytes: after.bytes + bytes, firstAt: after.firstAt ?? now, lastAt: now };
  }

  /** Records of connection decisions (4b.5), newest first, as read() reads the vault's: at most `limit`, older than `before`,
   * for one principal. Lines that cannot be read, and the vault's own records, are skipped. */
  readConnections(filter: { limit?: number; before?: string; for?: string } = {}): { records: ConnectionAccessRecord[]; more: boolean } {
    const limit = Math.max(1, Math.min(this.limits.readLimit, Math.floor(filter.limit ?? 100) || 100));
    const before = filter.before !== undefined ? Date.parse(filter.before) : undefined;
    const out: ConnectionAccessRecord[] = [];
    for (const name of [this.activeName, ...this.closed().map((f) => f.name)]) {
      let raw: string;
      try { raw = fs.readFileSync(path.join(this.dir, name), 'utf8'); } catch { continue; }
      const lines = raw.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) continue;
        let r: ConnectionAccessRecord;
        try { r = JSON.parse(lines[i]!) as ConnectionAccessRecord; } catch { continue; }
        if (!r || r.v !== 1 || r.kind !== 'connection' || typeof r.at !== 'string' || !r.for || !Array.isArray(r.connections)) continue;
        if (before !== undefined && !(Date.parse(r.at) < before)) continue;
        if (filter.for && `${r.for.kind}:${r.for.id ?? ''}` !== filter.for) continue;
        if (out.length >= limit) return { records: out, more: true };
        out.push(r);
      }
    }
    return { records: out, more: false };
  }

  /**
   * Records, newest first: at most `limit` of them, older than `before` when given, for one principal ("agent:<id>")
   * or one outcome when given. Lines that cannot be read are skipped.
   */
  read(filter: { limit?: number; before?: string; for?: string; outcome?: AccessOutcome } = {}): { records: VaultAccessRecord[]; more: boolean } {
    const limit = Math.max(1, Math.min(this.limits.readLimit, Math.floor(filter.limit ?? 100) || 100));
    const before = filter.before !== undefined ? Date.parse(filter.before) : undefined;
    const out: VaultAccessRecord[] = [];
    for (const name of [this.activeName, ...this.closed().map((f) => f.name)]) {
      let raw: string;
      try { raw = fs.readFileSync(path.join(this.dir, name), 'utf8'); } catch { continue; }
      const lines = raw.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) continue;
        let r: VaultAccessRecord;
        try { r = JSON.parse(lines[i]!) as VaultAccessRecord; } catch { continue; }
        if (!r || r.v !== 1 || typeof r.at !== 'string' || !r.for || !r.matched) continue;
        if (before !== undefined && !(Date.parse(r.at) < before)) continue;
        if (filter.outcome && r.outcome !== filter.outcome) continue;
        if (filter.for && `${r.for.kind}:${r.for.id ?? ''}` !== filter.for) continue;
        if (out.length >= limit) return { records: out, more: true };
        out.push(r);
      }
    }
    return { records: out, more: false };
  }

  /** How much is kept now: the files, their size together, and when the oldest record was made. */
  kept(): { files: number; bytes: number; oldest?: string } {
    const names = [...this.closed().map((f) => f.name).reverse(), this.activeName].filter((n) => fs.existsSync(path.join(this.dir, n)));
    let bytes = 0, oldest: string | undefined;
    for (const name of names) {
      try {
        const file = path.join(this.dir, name);
        bytes += fs.statSync(file).size;
        if (oldest) continue;
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(this.limits.lineBytes + 1), n = fs.readSync(fd, buf, 0, buf.length, 0), first = buf.subarray(0, n).toString('utf8').split('\n')[0];
          const at = first ? (JSON.parse(first) as { at?: string }).at : undefined;
          if (typeof at === 'string' && Number.isFinite(Date.parse(at))) oldest = at;
        } finally { fs.closeSync(fd); }
      } catch { /* a file that went or a torn first line: counted as far as it could be read */ }
    }
    return { files: names.length, bytes, ...(oldest ? { oldest } : {}) };
  }
}
