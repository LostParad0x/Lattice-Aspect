import fs from 'node:fs';
import path from 'node:path';
import { writeDurable, type DurableWriter } from '../../orchestration/store.js';
import type { RuntimeSink } from './contract.js';
import type { RuntimeCheckResult, RuntimeKey, RuntimeVersionChecks, RuntimeVersionFallback, RuntimeVersionRefusal, RuntimeVersionSeen } from '../../../shared/runtimes.js';
import type { ManagedEvent } from '../../../shared/unified.js';

/**
 * The versions of each managed CLI that Agentic OS has run (2026-11-11; the owner: "Seeing as these CLI's get updated
 * daily some weeks we need to have a way that the app supports the updated CLI's automatically. Pinning to one version is
 * not a solution."). One small file in the data folder, data/runtime-versions.json: per runtime and binary, each version
 * seen, when it was first and last seen, how many turns ran on it, the result of its last capability check (cli-checks.ts,
 * or for Codex its own schema, codex-contract.ts), the last turn refused on it and the last turn that could not drive it
 * and ran on another build (Claude Code). The catalog, System › Runtimes and Health read it; nothing here refuses anything.
 *
 * An adapter calls reportRuntimeVersion once a turn's runtime has reported the version it runs, just after its input has
 * gone; or when a check refused the turn before anything started (refused); or when a build could not be driven before
 * input and the turn moved to another (fallback). The service records it here and, on the first turn on a version this
 * data folder has not seen a turn on, writes one line in the conversation's activity saying so. Codex's adapter calls it
 * the same way: reportRuntimeVersion(sink, { runtime: 'codex', binary, version, checks }).
 *
 * The file has a schema version and is written crash-safely (a temporary file, fsync, rename, the previous copy kept as
 * .bak). A file written by a newer build is left untouched: the record then lives in memory only until that build runs.
 * What is read back is checked for shape (review of 2026-11-11): a hand-edited entry that does not fit is left out.
 */
export const RUNTIME_VERSIONS_SCHEMA = 1;
const MAX_PER_BINARY = 20, MAX_ENTRIES = 300;

/** The result of a binary's capability check for one version (three ways). */
export type VersionChecks = RuntimeVersionChecks;
/** One version seen (shared/runtimes.ts: the System panel and Health show these). */
export type VersionSeen = RuntimeVersionSeen;
/**
 * What an adapter reports about the runtime its turn runs on.
 * - checks: the binary's whole check (every option its adapter declares, or Codex's whole contract), three ways; undefined
 *   when the runtime has no check of its own (Hermes: what it reports in its ACP answers is its check).
 * - refused: a check refused this turn before anything was started (reason: the refusal), so the version is recorded as
 *   seen with that refusal, and no turn counted.
 * - fallback: this build could not be driven before input (reason) and the turn ran on another (ranOn); no turn counted for
 *   this one. The build that ran reports its own turn.
 */
export interface VersionReport { runtime: RuntimeKey; binary: string; version: string; checks?: { result: RuntimeCheckResult; missing?: string[]; unread?: string[] }; refused?: true; reason?: string; fallback?: { reason: string; ranOn: string } }

/** The program a record names: the executable, or for a script run by node its launcher (Cursor's cursor-agent.cmd, an
 * npm shim) or the script itself. */
export const programOf = (bin: { path: string; prefixArgs?: string[]; identityFiles?: string[] }): string => (bin.prefixArgs?.length ? (bin.identityFiles?.[0] ?? bin.prefixArgs[0]!) : bin.path);

interface VersionFile { schemaVersion: number; versions: VersionSeen[]; updatedAt?: string }

/** The name each runtime goes by in what this record says. */
export const RUNTIME_PROGRAM: Record<RuntimeKey, string> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok CLI', cursor: 'Cursor (removed)', antigravity: 'agy', opencode: 'OpenCode ACP', 'local-strata': 'Local · Strata', 'local-hermes': 'Hermes' };

// eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
const clean = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const sameBinary = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const RESULTS: readonly RuntimeCheckResult[] = ['passed', 'missing', 'unchecked'];
const isText = (v: unknown, max = 400): v is string => typeof v === 'string' && v.length <= max;
const texts = (v: unknown, n: number): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => isText(x)).slice(0, n) : undefined);

/** A loaded entry's check, refusal and fallback, kept only in their own shape. */
function shapeOf(e: VersionSeen): VersionSeen {
  const out: VersionSeen = { runtime: e.runtime, binary: e.binary, version: e.version, firstSeen: e.firstSeen, lastSeen: e.lastSeen, turns: Number.isFinite(e.turns) && e.turns >= 0 ? Math.floor(e.turns) : 0, ...(isText(e.firstTurnAt, 40) ? { firstTurnAt: e.firstTurnAt } : {}), ...(isText(e.lastTurnAt, 40) ? { lastTurnAt: e.lastTurnAt } : {}) };
  const c = e.checks as Partial<VersionChecks> | undefined;
  if (c && typeof c === 'object' && RESULTS.includes(c.result as RuntimeCheckResult) && isText(c.at, 40)) out.checks = { result: c.result!, at: c.at!, ...(texts(c.missing, 20)?.length ? { missing: texts(c.missing, 20) } : {}), ...(texts(c.unread, 5)?.length ? { unread: texts(c.unread, 5) } : {}) };
  const r = e.refused as Partial<RuntimeVersionRefusal> | undefined;
  if (r && typeof r === 'object' && isText(r.at, 40) && isText(r.reason, 600) && Number.isFinite(r.turns)) out.refused = { at: r.at!, turns: Math.max(1, Math.floor(r.turns!)), reason: r.reason!, ...(texts(r.missing, 20)?.length ? { missing: texts(r.missing, 20) } : {}) };
  const f = e.fallback as Partial<RuntimeVersionFallback> | undefined;
  if (f && typeof f === 'object' && isText(f.at, 40) && isText(f.reason, 600) && isText(f.ranOn, 80) && Number.isFinite(f.turns)) out.fallback = { at: f.at!, turns: Math.max(1, Math.floor(f.turns!)), reason: f.reason!, ranOn: f.ranOn! };
  return out;
}

export class RuntimeVersions {
  readonly file: string;
  /** Written by a newer build, or unreadable with no copy to fall back on: kept in memory only, the file untouched. */
  readOnly = false;
  readOnlyReason?: string;
  private entries: VersionSeen[] = [];

  constructor(dataDir: string, private readonly opts: { now?: () => number; writer?: DurableWriter } = {}) {
    this.file = path.join(dataDir, 'runtime-versions.json');
    this.entries = this.load();
  }

  private now(): string { return new Date(this.opts.now?.() ?? Date.now()).toISOString(); }

  private load(): VersionSeen[] {
    const parse = (file: string): VersionFile | undefined | 'missing' => {
      try { const v = JSON.parse(fs.readFileSync(file, 'utf8')) as VersionFile; return v && typeof v === 'object' ? v : undefined; }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : undefined; }
    };
    let got = parse(this.file);
    if (got === 'missing') return [];
    if (!got) {
      const bak = parse(`${this.file}.bak`);
      if (!bak || bak === 'missing') { this.readOnly = true; this.readOnlyReason = 'data/runtime-versions.json could not be read; it was left as it is and the versions seen are kept in memory until it is fixed or removed.'; return []; }
      got = bak;
    }
    const v = typeof got.schemaVersion === 'number' ? got.schemaVersion : 0;
    if (v > RUNTIME_VERSIONS_SCHEMA) {
      this.readOnly = true;
      this.readOnlyReason = `data/runtime-versions.json was written by a newer Lattice Aspect (schema ${v}; this build reads ${RUNTIME_VERSIONS_SCHEMA}). It is left untouched; versions seen are kept in memory only until that build runs again.`;
      return [];
    }
    return (Array.isArray(got.versions) ? got.versions : []).filter((e): e is VersionSeen => !!e && typeof e === 'object' && isText(e.runtime, 40) && isText(e.binary) && isText(e.version, 80) && isText(e.firstSeen, 40) && isText(e.lastSeen, 40)).map(shapeOf).slice(0, MAX_ENTRIES);
  }

  private save(): void {
    if (this.readOnly) return;
    try { (this.opts.writer ?? writeDurable)(this.file, JSON.stringify({ schemaVersion: RUNTIME_VERSIONS_SCHEMA, versions: this.entries, updatedAt: this.now() } satisfies VersionFile, null, 1)); }
    catch { /* the record is advice: a turn never waits on it or fails for it; the next write tries again */ }
  }

  /** Every version seen, newest first; one runtime's when named. Copies. */
  list(runtime?: RuntimeKey): VersionSeen[] {
    return this.entries.filter(e => !runtime || e.runtime === runtime).sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : a.lastSeen > b.lastSeen ? -1 : 0)).map(e => structuredClone(e));
  }

  /** The entry for this runtime, binary and version, if any. */
  find(runtime: RuntimeKey, binary: string, version: string): VersionSeen | undefined {
    const v = clean(version, 80);
    const e = this.entries.find(x => x.runtime === runtime && sameBinary(x.binary, binary) && x.version === v);
    return e ? structuredClone(e) : undefined;
  }

  private entry(runtime: RuntimeKey, binary: string, version: string, at: string): VersionSeen {
    const v = clean(version, 80), b = clean(binary, 400);
    let e = this.entries.find(x => x.runtime === runtime && sameBinary(x.binary, b) && x.version === v);
    if (!e) {
      e = { runtime, binary: b, version: v, firstSeen: at, lastSeen: at, turns: 0 };
      this.entries.push(e);
      // bounded: the oldest versions of this binary go first, then the oldest of all
      const mine = this.entries.filter(x => x.runtime === runtime && sameBinary(x.binary, b)).sort((x, y) => (x.lastSeen < y.lastSeen ? -1 : 1));
      for (const old of mine.slice(0, Math.max(0, mine.length - MAX_PER_BINARY))) this.entries.splice(this.entries.indexOf(old), 1);
      if (this.entries.length > MAX_ENTRIES) this.entries.sort((x, y) => (x.lastSeen < y.lastSeen ? 1 : -1)).splice(MAX_ENTRIES);
    }
    e.lastSeen = at;
    return e;
  }

  private static checksOf(c: VersionReport['checks'], at: string): VersionChecks | undefined {
    return c ? { result: c.result, at, ...(c.missing?.length ? { missing: c.missing.slice(0, 20) } : {}), ...(c.unread?.length ? { unread: c.unread.slice(0, 5) } : {}) } : undefined;
  }

  /** A check that refused a turn on this version before anything started. */
  refusedOn(report: VersionReport): VersionSeen {
    const at = this.now(), e = this.entry(report.runtime, report.binary, report.version, at);
    const checks = RuntimeVersions.checksOf(report.checks, at); if (checks) e.checks = checks;
    e.refused = { at, turns: (e.refused?.turns ?? 0) + 1, reason: clean(report.reason ?? 'refused before anything was sent', 600), ...(report.checks?.missing?.length ? { missing: report.checks.missing.slice(0, 20) } : {}) };
    this.save();
    return structuredClone(e);
  }

  /** A turn that could not drive this version before input and ran on another. */
  fellBack(report: VersionReport & { fallback: { reason: string; ranOn: string } }): VersionSeen {
    const at = this.now(), e = this.entry(report.runtime, report.binary, report.version, at);
    const checks = RuntimeVersions.checksOf(report.checks, at); if (checks) e.checks = checks;
    e.fallback = { at, turns: (e.fallback?.turns ?? 0) + 1, reason: clean(report.fallback.reason, 600), ranOn: clean(report.fallback.ranOn, 80) };
    this.save();
    return structuredClone(e);
  }

  /** A turn on this version. first: no turn on this runtime's version was recorded before, whatever the binary. */
  turn(report: VersionReport): { first: boolean; entry: VersionSeen } {
    const at = this.now(), version = clean(report.version, 80);
    const first = !this.entries.some(x => x.runtime === report.runtime && x.version === version && x.firstTurnAt);
    const e = this.entry(report.runtime, report.binary, version, at);
    e.turns += 1; e.lastTurnAt = at; e.firstTurnAt ??= at;
    const checks = RuntimeVersions.checksOf(report.checks, at); if (checks) e.checks = checks;
    this.save();
    return { first, entry: structuredClone(e) };
  }
}

const records = new Map<string, RuntimeVersions>();
/** The one record of a data folder (the service, the catalog, Health and System › Runtimes share it). */
export function runtimeVersions(dataDir: string): RuntimeVersions {
  const key = path.resolve(dataDir).toLowerCase();
  let r = records.get(key);
  if (!r) records.set(key, (r = new RuntimeVersions(dataDir)));
  return r;
}
/** For tests: forget the open records, so the next read loads the file again (a restart). */
export function forgetRuntimeVersions(): void { records.clear(); }

/**
 * The one call an adapter makes about the version its turn ran on: once the runtime has reported it, after the input has
 * gone; or, with refused, when a check refused the turn before anything started; or, with fallback, when this build could
 * not be driven before input and the turn moved to another. It never throws and never stops a turn; a sink without a record
 * (a test's) ignores it.
 */
/** The version a report carries for a build whose own version could not be read (a broken install still shows; second review
 * of 2026-11-11). */
export const UNREAD_VERSION = '(version not read)';
export function reportRuntimeVersion(sink: Pick<RuntimeSink, 'runtimeVersion'>, report: VersionReport): void {
  if (!report.version.trim() || !report.binary.trim()) return;
  try { sink.runtimeVersion?.({ ...report, version: clean(report.version, 80), binary: clean(report.binary, 400) }); } catch { /* advice only */ }
}

/** Where the service files a report: a refusal or a fallback as a version seen, a turn as a turn (with the notice when first). */
export function fileVersionReport(record: RuntimeVersions, report: VersionReport): { notice?: ReturnType<typeof versionNotice> } {
  if (report.fallback) { record.fellBack({ ...report, fallback: report.fallback }); return {}; }
  if (report.refused) { record.refusedOn(report); return {}; }
  const { first } = record.turn(report);
  return first ? { notice: versionNotice(report) } : {};
}

/** How a release's checks went, in the words the first-turn notice and Health use (review of 2026-11-11: the result first,
 * three ways). source: what the check reads, its help, or for Codex the protocol schema it generates for itself. */
export function checksSaid(checks: { result: RuntimeCheckResult; missing?: string[]; unread?: string[] } | undefined, source: 'help' | 'schema' = 'help'): string {
  if (!checks) return 'it identified itself and confirmed its mode before input';
  if (checks.result === 'passed') return 'its checks passed';
  if (checks.result === 'missing') return source === 'schema' ? `its schema does not offer everything its adapter uses (${checks.missing?.join('; ') || 'what it lacks was not kept'})` : `its help does not list ${checks.missing?.join(', ') || 'everything its adapter declares'}`;
  return `its options were not checked against its ${source} (${checks.unread?.join('; ') || 'it could not be read'})`;
}

/** The activity line for the first turn on a version: information, never a request to do anything. The binary's path is
 * not in it (review of 2026-11-11: the record keeps it). */
export function versionNotice(report: VersionReport): Omit<ManagedEvent, 'seq' | 'id' | 'sessionId' | 'actionId' | 'generation' | 'observedAt'> {
  return { kind: 'diagnostic', text: `First turn on ${RUNTIME_PROGRAM[report.runtime]} ${report.version}; ${checksSaid(report.checks, report.runtime === 'codex' ? 'schema' : 'help')}.`, detail: { versionNotice: { runtime: report.runtime, version: report.version } } };
}
