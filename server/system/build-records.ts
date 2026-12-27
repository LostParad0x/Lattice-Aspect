import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { userPaths } from '../lib/user-paths.js';
import { BUILD_MANIFEST_FILE, BUILD_MANIFEST_VERSION, BUILD_RECEIPT_VERSION, BUILD_RECORDS_DIR, BUILD_SOURCES_VERSION, DEFAULT_INSTANCE_LABEL, LOADED_IDENTITY_VERSION, buildManifestSchema, buildReceiptSchema, buildSourcesSchema, canonicalJson, checkReceiptSchema, instanceSchema, type BuildManifest, type BuildReceipt, type BuildSources, type CheckReceipt, type InstanceIdentity, type LoadedIdentity } from '../../shared/build-identity.js';

/**
 * Build identity for the service (Issues and Releases A2, 2026-11-19; shared/build-identity.ts says the design). Core:
 * nothing here belongs to a module, so the health route, the installer's confirmation and the health list work with
 * every module off.
 *
 *  - loadedIdentity(): the build this process loaded, read once at start (captureLoadedIdentity, start.ts) from the
 *    manifest beside the compiled code that is running (<dist>/build-manifest.json when this file runs from
 *    <dist>/server/server/system), with a random boot id. It is never read again: a manifest changed on disk later
 *    changes nothing this process reports. Run from source (development, tests) it is explicitly not known.
 *  - ensureInstance(): this data folder's stable instance identity, data/instance.json, made once when missing.
 *  - listBuildManifests(), listInstallReceipts(), listCheckReceipts(): the release controller's records in its backups
 *    folder, read with bounds (how many files, how big each), validated against the schemas, tolerant of fields a newer
 *    controller adds; a file that cannot be read or validated is skipped and counted, never thrown. They ingest nothing:
 *    a later step hands what they return to the issues domain service, which records each receipt id once.
 *  - readBuildSources() (A3): a build's frozen files' content ids, checked against its manifest's source fingerprint;
 *    server/issues/wiring.ts hands them to the domain service with the build, so an integration is confirmed by its files.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** A manifest's build id: the SHA-256 of its canonical JSON without its buildId field. */
export function buildIdOf(manifest: Record<string, unknown>): string {
  const rest = { ...manifest };
  delete rest.buildId;
  return sha256(canonicalJson(rest));
}

/**
 * The manifest of the build this code was compiled into: <dist>/build-manifest.json when `dir` is
 * <dist>/server/server/system (tsconfig.server.json's layout); undefined when it runs from source.
 */
export function compiledManifestFile(dir: string = here): string | undefined {
  const system = path.resolve(dir), inner = path.dirname(system), outer = path.dirname(inner), dist = path.dirname(outer);
  if (path.basename(system) !== 'system' || path.basename(inner) !== 'server' || path.basename(outer) !== 'server' || path.basename(dist) !== 'dist') return undefined;
  return path.join(dist, BUILD_MANIFEST_FILE);
}

export type ManifestProblem = 'missing' | 'unreadable' | 'invalid' | 'newer';
export interface ManifestRead { manifest?: BuildManifest; problem?: ManifestProblem }
const MANIFEST_MAX_BYTES = 2 * 1024 * 1024;
const RECEIPT_MAX_BYTES = 256 * 1024;

/** Reads a JSON file of at most maxBytes: { value } or { problem }. Links are not followed. */
function readJsonBounded(file: string, maxBytes: number): { value?: unknown; problem?: 'missing' | 'unreadable' | 'invalid' } {
  let stat: fs.Stats | undefined;
  try { stat = fs.lstatSync(file); } catch (error) { return { problem: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' }; }
  if (!stat.isFile() || stat.size > maxBytes) return { problem: 'unreadable' };
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { problem: 'unreadable' }; }
  try { return { value: JSON.parse(text.replace(/^\uFEFF/, '')) as unknown }; } catch { return { problem: 'invalid' }; }
}

/** A manifest file, validated: its version, its shape and that its buildId is its own. */
export function readManifestFile(file: string): ManifestRead {
  const read = readJsonBounded(file, MANIFEST_MAX_BYTES);
  if (read.problem) return { problem: read.problem };
  const raw = read.value as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { problem: 'invalid' };
  if (typeof raw.manifestVersion === 'number' && raw.manifestVersion > BUILD_MANIFEST_VERSION) return { problem: 'newer' };
  const parsed = buildManifestSchema.safeParse(raw);
  // the id is checked against the file as written, with any field a newer controller added
  if (!parsed.success || buildIdOf(raw) !== raw.buildId) return { problem: 'invalid' };
  return { manifest: parsed.data };
}

// ---------------------------------------------------------------- the instance

const INSTANCE_FILE = 'instance.json';
/** This data folder's instance, or undefined when there is none yet or it cannot be read. */
export function readInstance(dataDir: string): InstanceIdentity | undefined {
  const read = readJsonBounded(path.join(dataDir, INSTANCE_FILE), 16 * 1024);
  const v = read.value as { version?: unknown; id?: unknown; label?: unknown } | undefined;
  if (!v || typeof v !== 'object' || v.version !== 1) return undefined;
  const parsed = instanceSchema.safeParse({ id: v.id, label: typeof v.label === 'string' ? v.label.trim() : v.label });
  return parsed.success ? parsed.data : undefined;
}

/**
 * This data folder's instance, made once when missing: data/instance.json { version: 1, id, label, createdAt }, written
 * whole and linked into place, so two makers at once (the service and release.mjs) end with one. A file that is there but
 * cannot be read is left as it is and no instance is reported. scripts/build-identity.mjs ensureInstance does the same.
 */
export function ensureInstance(dataDir: string): InstanceIdentity | undefined {
  const found = readInstance(dataDir);
  const file = path.join(dataDir, INSTANCE_FILE);
  if (found || fs.existsSync(file) || !fs.statSync(dataDir, { throwIfNoEntry: false })?.isDirectory()) return found;
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx');
    try { fs.writeSync(fd, `${JSON.stringify({ version: 1, id: randomUUID(), label: DEFAULT_INSTANCE_LABEL, createdAt: new Date().toISOString() }, null, 1)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST' && !fs.existsSync(file)) fs.renameSync(tmp, file); }
  } catch { /* not made: reported as none */ } finally { fs.rmSync(tmp, { force: true }); }
  return readInstance(dataDir);
}

// ---------------------------------------------------------------- the loaded identity

/** What this process loaded, from a manifest file read now. Exported for tests; the service uses captureLoadedIdentity. */
export function readLoadedIdentity(opts: { manifestFile?: string; dataDir?: string; bootId?: string; now?: Date } = {}): LoadedIdentity {
  const base = { identityVersion: LOADED_IDENTITY_VERSION as typeof LOADED_IDENTITY_VERSION, bootId: opts.bootId ?? randomUUID(), startedAt: (opts.now ?? new Date()).toISOString() };
  const instance = opts.dataDir ? readInstance(opts.dataDir) : undefined;
  const withInstance = instance ? { instance } : {};
  if (!opts.manifestFile) return { ...base, known: false, reason: 'source', ...withInstance };
  const read = readManifestFile(opts.manifestFile);
  if (!read.manifest) return { ...base, known: false, reason: read.problem ?? 'invalid', ...withInstance };
  const m = read.manifest;
  return { ...base, known: true, buildId: m.buildId, stamp: m.stamp, builtAt: m.builtAt, source: { ...(m.source.commit ? { commit: m.source.commit } : {}), clean: m.source.clean, fingerprint: m.source.fingerprint }, components: m.components, ...withInstance };
}

let loaded: LoadedIdentity | undefined;
/**
 * Fixes this process's loaded identity, once: the first call reads the manifest beside the running code (or the file
 * named, for tests) and every later call returns that same identity, whatever the disk holds by then. start.ts calls it
 * before the service listens. manifestFile: null reads none (run from source).
 */
export function captureLoadedIdentity(opts: { manifestFile?: string | null; dataDir?: string } = {}): LoadedIdentity {
  if (loaded) return loaded;
  const file = opts.manifestFile === undefined ? compiledManifestFile() : opts.manifestFile ?? undefined;
  loaded = deepFreeze(readLoadedIdentity({ ...(file ? { manifestFile: file } : {}), ...(opts.dataDir ? { dataDir: opts.dataDir } : {}) }));
  return loaded;
}
/** The identity this process loaded at its start (captured now if nothing captured it before). */
export const loadedIdentity = (): LoadedIdentity => loaded ?? captureLoadedIdentity();

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const v of Object.values(value as object)) deepFreeze(v); Object.freeze(value); }
  return value;
}

/** What the health list's Build check compares: what this process loaded, and the manifest in its dist now. */
export interface BuildFacts { loaded: LoadedIdentity; onDisk?: { buildId?: string; builtAt?: string; problem?: ManifestProblem } }
/** Reads the manifest in dist now (a small file, no build is hashed) beside what was loaded. */
export function buildFacts(manifestFile: string | undefined = compiledManifestFile()): BuildFacts {
  const now = loadedIdentity();
  if (!manifestFile) return { loaded: now };
  const read = readManifestFile(manifestFile);
  return { loaded: now, onDisk: read.manifest ? { buildId: read.manifest.buildId, builtAt: read.manifest.builtAt } : { ...(read.problem ? { problem: read.problem } : {}) } };
}

// ---------------------------------------------------------------- the controller's records

/** The release controller's backups folder for this app: paths.backups, AGENTIC_OS_BACKUPS, else beside the app's folder. */
export function backupsFolder(config: { appRoot: string; dataDir: string; paths?: { backups?: string } }): string {
  return config.paths?.backups ?? userPaths({ appRoot: config.appRoot, set: { data: config.dataDir } }).backups;
}
export const recordsFolder = (backups: string): string => path.join(backups, BUILD_RECORDS_DIR);

export interface RecordReadOptions {
  /** The backups folder (backupsFolder(config)). */
  backups: string;
  /** How many records to return at most, newest first (default 200, at most 2,000). */
  limit?: number;
  /** A file name (the record's id and ".json") to leave out before anything is read or counted against limit: what a
   * caller already holds, or read in an earlier page (A3, server/issues/wiring.ts). */
  exclude?: (name: string) => boolean;
}
/** A bounded list of records: newest first, with how many files there were, how many were skipped and why. */
export interface RecordList<T> {
  items: T[];
  /** Files that looked like records of this kind (those exclude left out not counted). */
  total: number;
  /** Files read but left out: unreadable, too big, not valid, or of a newer format (counted again in newer). */
  skipped: number;
  newer: number;
  /** More records than limit: the oldest were not read. */
  truncated: boolean;
  /** The name of every file read this time, kept or skipped, newest first: the next page excludes them (A3). */
  read: string[];
}

function listDir(dir: string, pattern: RegExp): string[] {
  try { return fs.readdirSync(dir).filter((n) => pattern.test(n)); } catch { return []; }
}
const bound = (limit: number | undefined) => Math.max(1, Math.min(2000, Math.floor(limit ?? 200)));

/** The time a receipt's file name carries (its attempt or run, then its place in the attempt), for reading the newest first. */
const nameTime = (name: string): string => /(\d{8}-\d{6}-[0-9a-f]{6})(?:-\d{2,4}-[a-z-]+)?\.json$/.exec(name)?.[0] ?? name;
/** A build record's name carries no time: it was written once, when the build was made, so its file time says when. */
const fileTime = (dir: string) => (name: string): string => { try { return String(fs.statSync(path.join(dir, name)).mtimeMs).padStart(20, '0'); } catch { return ''; } };
/** Reads the newest files (by when) of a records folder through parse; at most limit of them. */
function readRecords<T>(dir: string, pattern: RegExp, limit: number | undefined, parse: (value: unknown) => T | 'newer' | undefined, maxBytes: number, order: (a: T, b: T) => number, when: (name: string) => string = nameTime, exclude?: (name: string) => boolean): RecordList<T> {
  const keyed = listDir(dir, pattern).filter((name) => !exclude?.(name)).map((name) => ({ name, at: when(name) }));
  const names = keyed.sort((a, b) => b.at.localeCompare(a.at)).map((k) => k.name), max = bound(limit);
  const items: T[] = [];
  let skipped = 0, newer = 0;
  for (const name of names.slice(0, max)) {
    const read = readJsonBounded(path.join(dir, name), maxBytes);
    const got = read.problem ? undefined : parse(read.value);
    if (got === 'newer') { skipped++; newer++; continue; }
    if (got === undefined) { skipped++; continue; }
    items.push(got);
  }
  return { items: items.sort(order), total: names.length, skipped, newer, truncated: names.length > max, read: names.slice(0, max) };
}

const isNewer = (value: unknown, key: string, current: number) => !!value && typeof value === 'object' && typeof (value as Record<string, unknown>)[key] === 'number' && ((value as Record<string, number>)[key] as number) > current;

/** Every build the controller recorded (records/builds/<buildId>.json), newest build first. Each is checked to be its own id. */
export function listBuildManifests(opts: RecordReadOptions): RecordList<BuildManifest> {
  const dir = path.join(recordsFolder(opts.backups), 'builds');
  return readRecords<BuildManifest>(dir, /^[0-9a-f]{64}\.json$/, opts.limit, (value) => {
    if (isNewer(value, 'manifestVersion', BUILD_MANIFEST_VERSION)) return 'newer';
    const parsed = buildManifestSchema.safeParse(value);
    return parsed.success && buildIdOf(value as Record<string, unknown>) === parsed.data.buildId ? parsed.data : undefined;
  }, MANIFEST_MAX_BYTES, (a, b) => b.builtAt.localeCompare(a.builtAt), fileTime(dir), opts.exclude);
}

/** One hash for a set of files: their paths and contents' hashes, in code-unit order (scripts/build-identity.mjs fingerprintOf). */
export function fingerprintOf(files: Record<string, string>): string {
  return sha256(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n'));
}
const SOURCES_MAX_BYTES = 16 * 1024 * 1024;
export type SourcesProblem = 'missing' | 'unreadable' | 'invalid' | 'newer' | 'mismatch';
/**
 * A build's source content ids (A3: records/sources/<buildId>.json, shared/build-identity.ts buildSourcesSchema), checked
 * against the manifest the caller already validated: the file must name that build and its files' fingerprint must be the
 * manifest's source fingerprint (which the build id covers), so nothing in it can be other than what was frozen. A build
 * from before A3, or one whose tree was too big, has none: { problem: 'missing' }. Never throws.
 */
export function readBuildSources(opts: { backups: string; manifest: Pick<BuildManifest, 'buildId' | 'source'> }): { sources?: BuildSources; problem?: SourcesProblem } {
  if (!/^[0-9a-f]{64}$/.test(opts.manifest.buildId)) return { problem: 'invalid' };
  const read = readJsonBounded(path.join(recordsFolder(opts.backups), 'sources', `${opts.manifest.buildId}.json`), SOURCES_MAX_BYTES);
  if (read.problem) return { problem: read.problem };
  if (isNewer(read.value, 'sourcesVersion', BUILD_SOURCES_VERSION)) return { problem: 'newer' };
  const parsed = buildSourcesSchema.safeParse(read.value);
  if (!parsed.success) return { problem: 'invalid' };
  const s = parsed.data;
  if (s.buildId !== opts.manifest.buildId || s.fingerprint !== opts.manifest.source.fingerprint || fingerprintOf(s.files) !== s.fingerprint) return { problem: 'mismatch' };
  // an eol entry stands only beside a file the frozen tree holds
  const eol = s.eol ? Object.fromEntries(Object.entries(s.eol).filter(([rel]) => Object.prototype.hasOwnProperty.call(s.files, rel))) : undefined;
  return { sources: { ...s, ...(eol ? { eol } : {}) } };
}

/** Every install, rollback and restore receipt (records/receipts/), newest attempt first, each attempt's stages in order. */
export function listInstallReceipts(opts: RecordReadOptions): RecordList<BuildReceipt> {
  const dir = path.join(recordsFolder(opts.backups), 'receipts');
  return readRecords<BuildReceipt>(dir, /^ir-[0-9a-z-]+\.json$/, opts.limit, (value) => {
    if (isNewer(value, 'receiptVersion', BUILD_RECEIPT_VERSION)) return 'newer';
    const parsed = buildReceiptSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  }, RECEIPT_MAX_BYTES, (a, b) => (a.attemptId === b.attemptId ? a.seq - b.seq : b.attemptId.localeCompare(a.attemptId)), nameTime, opts.exclude);
}

/** Every check receipt (records/checks/), newest first. */
export function listCheckReceipts(opts: RecordReadOptions): RecordList<CheckReceipt> {
  const dir = path.join(recordsFolder(opts.backups), 'checks');
  return readRecords<CheckReceipt>(dir, /^cr-[0-9a-z-]+\.json$/, opts.limit, (value) => {
    if (isNewer(value, 'receiptVersion', BUILD_RECEIPT_VERSION)) return 'newer';
    const parsed = checkReceiptSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  }, RECEIPT_MAX_BYTES, (a, b) => b.startedAt.localeCompare(a.startedAt), nameTime, opts.exclude);
}
