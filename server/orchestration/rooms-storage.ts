import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { writeDurable } from './store.js';
import { renameWithRetry, writeFileDurable } from '../lib/durable-write.js';
import { coded } from '../lib/http.js';
import type { Backend } from '../../shared/unified.js';
import type { RoomDelivery, RoomMessage } from '../../shared/rooms.js';
import type { RoomState, StoredRoom } from './rooms.js';
import {
  LATTICE_AUTHORITY_MIN_READER,
  LATTICE_STORE,
  readLatticeSchemaMarker,
  type LatticeSchemaMarker,
} from '../db/data-schema.js';
import { LatticeDb } from '../db/lattice-db.js';
import { getOpenOrStartingPersistenceDb } from '../db/persistence-owner.js';
import {
  compareRoomsWithShadow,
  importLegacyRoomsState,
  loadLegacyRoomsStateFromSqlite,
  verifyRoomsSemanticEquivalence,
} from './rooms-sqlite.js';

import {
  NATIVE_ROOMS_COMPARE_SWITCH,
  NATIVE_ROOMS_SQLITE_SWITCH,
  isRoomsCompareEnabled,
  isRoomsSqliteEnabled,
} from '../native-hosts/flags.js';

export const ROOM_SCHEMA = 2;
export const ROOMS_SQLITE_SENTINEL_SCHEMA = 3;
export const ROOMS_SQLITE_EXPORT_ENDPOINT = '/api/rooms/export-sqlite' as const;
export const ROOMS_SQLITE_EXPORT_CLI_COMMAND = 'node scripts/export-sqlite-rooms.mjs' as const;
export const ROOMS_CUTOVER_TRANSITION_FILE = 'rooms-cutover-transition.json' as const;

export {
  NATIVE_ROOMS_SQLITE_SWITCH,
  NATIVE_ROOMS_COMPARE_SWITCH,
  isRoomsSqliteEnabled,
  isRoomsCompareEnabled,
};

export type RoomStorageBackend = 'json' | 'sqlite';

export interface RoomsAuthoritySummary {
  readonly backend: 'json' | 'sqlite';
  readonly authoritativeStore: 'legacy-json' | 'sqlite' | 'refused-rollback';
  readonly rollbackRefusedReason?: string;
  readonly cutoverSnapshotPath?: string;
  readonly lastExportAt?: string;
}

export interface RoomsSqliteAuthorityMarker {
  readonly version: 1;
  readonly authoritative: boolean;
  readonly cutoverId?: string;
  readonly tookAuthorityAt: string;
  readonly updatedAt: string;
  readonly cutoverSnapshotPath?: string;
  readonly cutoverSourceSha256?: string;
  readonly sentinelSha256?: string;
  readonly lastSqliteCommitAt?: string;
  readonly exportedToJsonAt?: string;
  readonly exportedJsonSha256?: string;
}

export interface RoomsCutoverTransitionRecord {
  readonly version: 1;
  readonly cutoverId: string;
  readonly startedAt: string;
  readonly updatedAt?: string;
  readonly state: 'fencing' | 'fenced' | 'committed';
  readonly cutoverSnapshotPath?: string;
  readonly hadPreCutoverFile: boolean;
  readonly preCutoverSha256?: string;
  readonly sentinelSha256?: string;
  readonly priorSchemaMarker: LatticeSchemaMarker | null;
  readonly priorUserVersion: number;
  readonly hadPriorStoreInit?: boolean;
  readonly error?: string;
}

export type RoomsCutoverRecoveryResult =
  | { readonly outcome: 'none' }
  | { readonly outcome: 'completed'; readonly cutoverId: string }
  | {
      readonly outcome: 'undone';
      readonly cutoverId: string;
      readonly compatibilityRestored: boolean;
      readonly retainedMinReader: number;
    }
  | { readonly outcome: 'refused'; readonly reason: string };

export function doRoomsCutoverMarkersMatch(
  dbMarker: RoomsSqliteAuthorityMarker | undefined,
  fileMarker: RoomsSqliteAuthorityMarker | undefined,
): boolean {
  if (!dbMarker || !fileMarker) return false;
  if (dbMarker.authoritative !== true || fileMarker.authoritative !== true) return false;
  if ((dbMarker.cutoverId !== undefined || fileMarker.cutoverId !== undefined) && dbMarker.cutoverId !== fileMarker.cutoverId) {
    return false;
  }
  if (dbMarker.tookAuthorityAt !== fileMarker.tookAuthorityAt) return false;
  if (dbMarker.sentinelSha256 !== fileMarker.sentinelSha256) return false;
  return true;
}

export interface RoomStorageLoadResult {
  readonly state: RoomState;
  readonly migrated?: boolean;
  readonly unavailable?: string;
}

/**
 * Single storage contract behind `RoomService` with two implementations:
 * - `JsonRoomStorage` (`rooms/rooms.json`, the default authoritative store)
 * - `SqliteRoomStorage` (`lattice/lattice.sqlite`, opt-in behind `LATTICE_NATIVE_ROOMS_SQLITE`)
 */
export interface RoomStorage {
  readonly backend: RoomStorageBackend;
  load(): RoomStorageLoadResult;
  save(state: RoomState): void;
  authoritySummary?(): RoomsAuthoritySummary;
  attachSharedDb?(getDb: (() => LatticeDb | undefined) | undefined): void;
  releaseStandaloneDb?(): void;
  close?(): void;
}

export const META_ROOMS_STORE_INIT = 'rooms_store:initialized';
export const META_ROOMS_STORE_AUX = 'rooms_store:aux';
export const META_ROOM_SCHEMA_VERSION = 'room_schema_version';
export const META_ROOMS_SQLITE_AUTHORITATIVE = 'rooms_sqlite_authoritative';
export const META_ROOMS_SQLITE_AUTHORITY_JSON = 'rooms_sqlite:authority';

const AUTHORITY_MARKER_FILENAME = 'sqlite-authority.json';
const MAX_CUTOVER_SNAPSHOTS = 3;
const MAX_EXPORT_BACKUPS = 3;
const NEWER_ROOMS_MSG = 'Shared rooms were saved by a newer Lattice Aspect. This build leaves them untouched and read-only.';

function sha256Buffer(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function authorityMarkerPath(dataDir: string): string {
  return path.join(dataDir, 'rooms', AUTHORITY_MARKER_FILENAME);
}

function cutoverTransitionPath(dataDir: string): string {
  return path.join(dataDir, LATTICE_STORE, ROOMS_CUTOVER_TRANSITION_FILE);
}

function parseLatticeSchemaMarkerShape(raw: unknown): LatticeSchemaMarker | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.store !== LATTICE_STORE) return undefined;
  if (
    typeof obj.version !== 'number'
    || !Number.isInteger(obj.version)
    || obj.version < 1
    || typeof obj.minReader !== 'number'
    || !Number.isInteger(obj.minReader)
    || obj.minReader < 1
    || obj.minReader > obj.version
  ) {
    return undefined;
  }
  if (typeof obj.ignoredByOlder !== 'boolean') return undefined;
  if (typeof obj.writtenAt !== 'string' || !obj.writtenAt.trim()) return undefined;
  let sqliteOnlyFeatures: string[] | undefined;
  if (obj.sqliteOnlyFeatures !== undefined) {
    if (!Array.isArray(obj.sqliteOnlyFeatures) || obj.sqliteOnlyFeatures.some((f) => typeof f !== 'string' || !f.trim())) {
      return undefined;
    }
    sqliteOnlyFeatures = [...new Set(obj.sqliteOnlyFeatures.map((f) => f.trim()))];
  }
  return {
    store: LATTICE_STORE,
    version: obj.version,
    minReader: obj.minReader,
    ignoredByOlder: obj.ignoredByOlder,
    writtenAt: obj.writtenAt,
    ...(sqliteOnlyFeatures && sqliteOnlyFeatures.length > 0 ? { sqliteOnlyFeatures } : {}),
  };
}

function parseCutoverTransition(raw: unknown): RoomsCutoverTransitionRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return undefined;
  if (typeof obj.cutoverId !== 'string' || !obj.cutoverId.trim()) return undefined;
  if (obj.state !== 'fencing' && obj.state !== 'fenced' && obj.state !== 'committed') return undefined;
  if (typeof obj.startedAt !== 'string' || !obj.startedAt.trim()) return undefined;
  if (typeof obj.hadPreCutoverFile !== 'boolean') return undefined;
  if (typeof obj.priorUserVersion !== 'number' || !Number.isInteger(obj.priorUserVersion) || obj.priorUserVersion < 0) {
    return undefined;
  }
  let priorSchemaMarker: LatticeSchemaMarker | null;
  if (obj.priorSchemaMarker === null) {
    priorSchemaMarker = null;
  } else {
    const parsedMarker = parseLatticeSchemaMarkerShape(obj.priorSchemaMarker);
    if (!parsedMarker) return undefined;
    priorSchemaMarker = parsedMarker;
  }
  return {
    version: 1,
    cutoverId: obj.cutoverId.trim(),
    state: obj.state,
    startedAt: obj.startedAt,
    hadPreCutoverFile: obj.hadPreCutoverFile,
    priorSchemaMarker,
    priorUserVersion: obj.priorUserVersion,
    ...(typeof obj.updatedAt === 'string' ? { updatedAt: obj.updatedAt } : {}),
    ...(typeof obj.cutoverSnapshotPath === 'string' && obj.cutoverSnapshotPath ? { cutoverSnapshotPath: obj.cutoverSnapshotPath } : {}),
    ...(typeof obj.preCutoverSha256 === 'string' && obj.preCutoverSha256 ? { preCutoverSha256: obj.preCutoverSha256 } : {}),
    ...(typeof obj.sentinelSha256 === 'string' && obj.sentinelSha256 ? { sentinelSha256: obj.sentinelSha256 } : {}),
    ...(typeof obj.hadPriorStoreInit === 'boolean' ? { hadPriorStoreInit: obj.hadPriorStoreInit } : {}),
    ...(typeof obj.error === 'string' ? { error: obj.error } : {}),
  };
}

type CutoverTransitionRead =
  | { readonly status: 'missing' }
  | { readonly status: 'ok'; readonly record: RoomsCutoverTransitionRecord }
  | { readonly status: 'corrupt'; readonly reason: string };

function readCutoverTransition(dataDir: string): CutoverTransitionRead {
  const filePath = cutoverTransitionPath(dataDir);
  if (!fs.existsSync(filePath)) return { status: 'missing' };
  try {
    const parsed = parseCutoverTransition(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    if (!parsed) {
      return {
        status: 'corrupt',
        reason: `The SQLite rooms cutover transition record (${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}) is invalid. Rooms are left read-only until repaired or restored from the pre-cutover snapshot.`,
      };
    }
    return { status: 'ok', record: parsed };
  } catch {
    return {
      status: 'corrupt',
      reason: `The SQLite rooms cutover transition record (${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}) could not be read. Rooms are left read-only until repaired or restored from the pre-cutover snapshot.`,
    };
  }
}

function writeCutoverTransition(dataDir: string, record: RoomsCutoverTransitionRecord): void {
  const filePath = cutoverTransitionPath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeDurable(filePath, JSON.stringify(record, null, 2));
}

function removeCutoverTransition(dataDir: string): void {
  try {
    fs.rmSync(cutoverTransitionPath(dataDir), { force: true });
  } catch {
    // Best-effort cleanup once final authority state is verified.
  }
}

export interface RoomsStorageStatusPayload extends RoomsAuthoritySummary {
  readonly readOnly: boolean;
  readonly readOnlyReason: string | null;
  readonly canExport: boolean;
  readonly canExportSqlite: boolean;
  readonly hasCutoverSnapshot: boolean;
  readonly exportEndpoint: typeof ROOMS_SQLITE_EXPORT_ENDPOINT;
  readonly exportCommand: typeof ROOMS_SQLITE_EXPORT_CLI_COMMAND;
}

export function buildRoomsStorageStatus(summary: RoomsAuthoritySummary, readOnlyReason?: string): RoomsStorageStatusPayload {
  const canExport = summary.authoritativeStore === 'refused-rollback';
  return {
    ...summary,
    readOnly: Boolean(readOnlyReason),
    readOnlyReason: readOnlyReason ?? null,
    canExport,
    canExportSqlite: canExport,
    hasCutoverSnapshot: Boolean(summary.cutoverSnapshotPath),
    exportEndpoint: ROOMS_SQLITE_EXPORT_ENDPOINT,
    exportCommand: ROOMS_SQLITE_EXPORT_CLI_COMMAND,
  };
}

export interface FullRoomsParityReport {
  readonly equivalent: boolean;
  readonly checkedRooms: number;
  readonly checkedMessages: number;
  readonly checkedDeliveries: number;
  readonly checkedTeams: number;
  readonly checkedTasks: number;
  readonly missingRooms: readonly string[];
  readonly extraRooms: readonly string[];
  readonly mismatchedRooms: readonly string[];
  readonly missingMessages: ReadonlyArray<{ readonly roomId: string; readonly seq: number }>;
  readonly extraMessages: ReadonlyArray<{ readonly roomId: string; readonly seq: number }>;
  readonly mismatchedMessages: ReadonlyArray<{ readonly roomId: string; readonly seq: number; readonly field: string }>;
  readonly missingDeliveries: readonly string[];
  readonly extraDeliveries: readonly string[];
  readonly mismatchedDeliveries: readonly string[];
  readonly mismatchedNextSeq: readonly string[];
  readonly mismatchedAux: readonly string[];
  readonly semanticMismatches: ReadonlyArray<{ readonly scope: string; readonly roomId?: string; readonly detail: string }>;
}

function buildRollbackRefusalReason(): string {
  return `Shared rooms were committed authoritatively to SQLite (LATTICE_NATIVE_ROOMS_SQLITE=on). Switching back to JSON without exporting would serve stale or missing rooms.json, so rooms are read-only. Re-enable LATTICE_NATIVE_ROOMS_SQLITE=on, invoke POST ${ROOMS_SQLITE_EXPORT_ENDPOINT}, or run "${ROOMS_SQLITE_EXPORT_CLI_COMMAND} --data-dir <data-dir>" to export and verify rooms.json before switching off.`;
}

export function isRoomsSqliteSentinel(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return obj.sqliteAuthoritative === true && Number(obj.schemaVersion) > ROOM_SCHEMA;
}

function isRoomsSqliteSentinelFile(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    return isRoomsSqliteSentinel(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return false;
  }
}

export { readAuthorityMarkerFile as readRoomsAuthorityMarkerFile, readRoomsSqliteSentinel };

function readRoomsSqliteSentinel(filePath: string): { readonly sha256: string; readonly cutoverId?: string } | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const bytes = fs.readFileSync(filePath);
    const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    if (!isRoomsSqliteSentinel(parsed)) return undefined;
    const obj = parsed as Record<string, unknown>;
    return {
      sha256: sha256Buffer(bytes),
      ...(typeof obj.cutoverId === 'string' && obj.cutoverId.trim() ? { cutoverId: obj.cutoverId.trim() } : {}),
    };
  } catch {
    return undefined;
  }
}

function buildRoomsSqliteSentinel(marker: RoomsSqliteAuthorityMarker): {
  readonly serialized: string;
  readonly sha256: string;
} {
  const sentinel = {
    schemaVersion: ROOMS_SQLITE_SENTINEL_SCHEMA,
    sqliteAuthoritative: true,
    authorityStore: `${LATTICE_STORE}/lattice.sqlite`,
    ...(marker.cutoverId ? { cutoverId: marker.cutoverId } : {}),
    cutoverAt: marker.tookAuthorityAt,
    updatedAt: marker.updatedAt,
    ...(marker.cutoverSnapshotPath ? { cutoverSnapshotPath: marker.cutoverSnapshotPath } : {}),
    notice: `Shared rooms were moved to SQLite (${LATTICE_STORE}/lattice.sqlite). An older Lattice Aspect build cannot safely read or write rooms.json here. Export verified JSON via POST ${ROOMS_SQLITE_EXPORT_ENDPOINT} or "${ROOMS_SQLITE_EXPORT_CLI_COMMAND} --data-dir <data-dir>" before switching back.`,
  };
  const serialized = JSON.stringify(sentinel, null, 2);
  return { serialized, sha256: sha256Buffer(serialized) };
}

function writeRoomsSqliteSentinel(
  dataDir: string,
  marker: RoomsSqliteAuthorityMarker,
): { readonly path: string; readonly sha256: string } {
  const filePath = path.join(dataDir, 'rooms', 'rooms.json');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const { serialized, sha256: expectedSha256 } = buildRoomsSqliteSentinel(marker);
  writeDurable(filePath, serialized);
  const diskBytes = fs.readFileSync(filePath);
  const actualSha256 = sha256Buffer(diskBytes);
  if (actualSha256 !== expectedSha256 || !isRoomsSqliteSentinelFile(filePath)) {
    throw new Error('Failed to verify rooms.json SQLite cutover sentinel on disk after write.');
  }
  return { path: filePath, sha256: actualSha256 };
}

function parseAuthorityMarker(raw: unknown): RoomsSqliteAuthorityMarker | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.authoritative !== 'boolean') return undefined;
  if (typeof obj.tookAuthorityAt !== 'string' || typeof obj.updatedAt !== 'string') return undefined;
  return {
    version: 1,
    authoritative: obj.authoritative,
    ...(typeof obj.cutoverId === 'string' && obj.cutoverId.trim() ? { cutoverId: obj.cutoverId.trim() } : {}),
    tookAuthorityAt: obj.tookAuthorityAt,
    updatedAt: obj.updatedAt,
    ...(typeof obj.cutoverSnapshotPath === 'string' ? { cutoverSnapshotPath: obj.cutoverSnapshotPath } : {}),
    ...(typeof obj.cutoverSourceSha256 === 'string' ? { cutoverSourceSha256: obj.cutoverSourceSha256 } : {}),
    ...(typeof obj.sentinelSha256 === 'string' ? { sentinelSha256: obj.sentinelSha256 } : {}),
    ...(typeof obj.lastSqliteCommitAt === 'string' ? { lastSqliteCommitAt: obj.lastSqliteCommitAt } : {}),
    ...(typeof obj.exportedToJsonAt === 'string' ? { exportedToJsonAt: obj.exportedToJsonAt } : {}),
    ...(typeof obj.exportedJsonSha256 === 'string' ? { exportedJsonSha256: obj.exportedJsonSha256 } : {}),
  };
}

type AuthorityFileRead =
  | { readonly status: 'missing' }
  | { readonly status: 'ok'; readonly marker: RoomsSqliteAuthorityMarker }
  | { readonly status: 'corrupt'; readonly reason: string };

function readAuthorityMarkerFile(dataDir: string): AuthorityFileRead {
  const filePath = authorityMarkerPath(dataDir);
  if (!fs.existsSync(filePath)) return { status: 'missing' };
  try {
    const parsed = parseAuthorityMarker(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    if (!parsed) {
      return {
        status: 'corrupt',
        reason: `The SQLite rooms authority marker (rooms/sqlite-authority.json) is invalid. Rooms are left read-only until repaired or exported via POST ${ROOMS_SQLITE_EXPORT_ENDPOINT} or "${ROOMS_SQLITE_EXPORT_CLI_COMMAND} --data-dir <data-dir>".`,
      };
    }
    return { status: 'ok', marker: parsed };
  } catch {
    return {
      status: 'corrupt',
      reason: `The SQLite rooms authority marker (rooms/sqlite-authority.json) could not be read. Rooms are left read-only until repaired or exported via POST ${ROOMS_SQLITE_EXPORT_ENDPOINT} or "${ROOMS_SQLITE_EXPORT_CLI_COMMAND} --data-dir <data-dir>".`,
    };
  }
}

/** Whether `rooms/sqlite-authority.json` is a valid marker saying SQLite holds the rooms (a file read, no lock, no database). */
export function roomsSqliteMarkerAuthoritative(dataDir: string): boolean {
  const read = readAuthorityMarkerFile(dataDir);
  return read.status === 'ok' && read.marker.authoritative;
}

/** Only a fresh-folder setup may retry an uncommitted empty store. Recovery still verifies the file before undo. */
export function roomsEmptyCutoverInterrupted(dataDir: string): boolean {
  const journal = readCutoverTransition(dataDir);
  return journal.status === 'ok' && !journal.record.hadPreCutoverFile && journal.record.state !== 'committed';
}

/** Choose recovery, never grant writes. The ordinary recovery path also verifies the sentinel, schema and DB flags. */
export function roomsSqliteCommitPending(dataDir: string): boolean {
  const journal = readCutoverTransition(dataDir);
  if (journal.status !== 'ok' || !journal.record.cutoverId || readAuthorityMarkerFile(dataDir).status !== 'missing') return false;
  const db = probeSqliteAuthorityReadOnly(dataDir);
  return db?.marker?.authoritative === true && db.marker.cutoverId === journal.record.cutoverId;
}

function writeAuthorityMarkerFile(dataDir: string, marker: RoomsSqliteAuthorityMarker): void {
  const filePath = authorityMarkerPath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeDurable(filePath, JSON.stringify(marker, null, 2));
}

function probeSqliteAuthorityReadOnly(dataDir: string): { readonly authoritative: boolean; readonly marker?: RoomsSqliteAuthorityMarker } | undefined {
  const dbPath = path.join(dataDir, LATTICE_STORE, 'lattice.sqlite');
  if (!fs.existsSync(dbPath)) return undefined;
  let raw: DatabaseSync | undefined;
  try {
    raw = new DatabaseSync(dbPath, { readOnly: true });
    raw.exec('PRAGMA busy_timeout = 1000;');
    const authRow = raw.prepare('SELECT value FROM metadata WHERE key = ?').get(META_ROOMS_SQLITE_AUTHORITATIVE) as { value?: string } | undefined;
    const jsonRow = raw.prepare('SELECT value FROM metadata WHERE key = ?').get(META_ROOMS_SQLITE_AUTHORITY_JSON) as { value?: string } | undefined;
    let marker: RoomsSqliteAuthorityMarker | undefined;
    if (typeof jsonRow?.value === 'string') {
      try {
        marker = parseAuthorityMarker(JSON.parse(jsonRow.value));
      } catch {
        marker = undefined;
      }
    }
    if (marker) {
      return { authoritative: marker.authoritative, marker };
    }
    if (authRow?.value === '1') {
      return { authoritative: true };
    }
    return { authoritative: false };
  } catch {
    return undefined;
  } finally {
    try {
      raw?.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Takes a conditional, content-deduplicated, bounded, atomic snapshot of `rooms.json` before
 * cutover into SQLite or before overwriting `rooms.json` on reverse export.
 */
function takeBoundedAtomicRoomsBackup(
  roomsJsonPath: string,
  kind: 'pre-sqlite-cutover' | 'pre-export',
  maxFiles: number,
  existingPath?: string,
  existingSha256?: string,
): { readonly path: string; readonly sha256: string } | undefined {
  if (!fs.existsSync(roomsJsonPath)) return undefined;
  const bytes = fs.readFileSync(roomsJsonPath);
  const sha256 = sha256Buffer(bytes);
  if (existingPath && existingSha256 === sha256 && fs.existsSync(existingPath)) {
    return { path: existingPath, sha256 };
  }

  const dir = path.dirname(roomsJsonPath);
  const base = path.basename(roomsJsonPath);
  const short = sha256.slice(0, 12);
  const target = path.join(dir, `${base}.${kind}.${short}.bak`);

  if (fs.existsSync(target)) {
    try {
      if (sha256Buffer(fs.readFileSync(target)) === sha256) {
        return { path: target, sha256 };
      }
    } catch {
      // fall through and replace corrupt backup
    }
  }

  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, target);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }

  // Enforce bounded retention (newest first, never pruning the just-created target).
  const prefix = `${base}.${kind}.`;
  try {
    const matching = fs.readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
      .map((name) => {
        const full = path.join(dir, name);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
        return { full, mtimeMs };
      })
      .sort((a, b) => (a.full === target ? -1 : b.full === target ? 1 : b.mtimeMs - a.mtimeMs));
    for (const stale of matching.slice(Math.max(1, maxFiles))) {
      try { fs.rmSync(stale.full, { force: true }); } catch {}
    }
  } catch {
    // Best-effort retention pruning.
  }

  return { path: target, sha256 };
}

export function emptyRoomState(): RoomState {
  return {
    schemaVersion: ROOM_SCHEMA,
    rooms: [],
    messages: [],
    deliveries: [],
    nextSeq: {},
    teams: [],
    tasks: [],
    actions: [],
    activity: [],
    artifacts: [],
  };
}

/** Schema 1 (fixed claude/codex slots) to schema 2: the slot becomes the participant's id and handle. */
export function migrateRoomStateV1(value: {
  rooms: Array<Record<string, any>>;
  messages: RoomMessage[];
  deliveries: Array<Record<string, any>>;
  nextSeq?: Record<string, number>;
}): RoomState {
  const rooms = value.rooms.map((r) => ({
    ...r,
    version: 2 as const,
    participants: (r.participants as Array<Record<string, any>>).map((p) => ({
      id: p.slot,
      handle: p.slot,
      provider: p.slot as Backend,
      sessionId: p.sessionId,
      cursor: p.cursor,
      ...(p.seen ? { seen: p.seen } : {}),
    })),
  })) as StoredRoom[];
  const deliveries = value.deliveries.map(({ slot, ...d }) => ({ ...d, participantId: slot })) as RoomDelivery[];
  return { ...emptyRoomState(), rooms, messages: value.messages, deliveries, nextSeq: value.nextSeq ?? {} };
}

export class JsonRoomStorage implements RoomStorage {
  readonly backend = 'json' as const;
  readonly dataDir: string;
  readonly file: string;
  private lastAuthority: RoomsAuthoritySummary = { backend: 'json', authoritativeStore: 'legacy-json' };

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    const dir = path.join(dataDir, 'rooms');
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'rooms.json');
  }

  authoritySummary(): RoomsAuthoritySummary {
    return { ...this.lastAuthority };
  }

  load(): RoomStorageLoadResult {
    const transitionRead = readCutoverTransition(this.dataDir);
    if (transitionRead.status === 'corrupt') {
      this.lastAuthority = {
        backend: 'json',
        authoritativeStore: 'refused-rollback',
        rollbackRefusedReason: transitionRead.reason,
      };
      return { state: emptyRoomState(), unavailable: transitionRead.reason };
    }
    if (transitionRead.status === 'ok') {
      const dbPath = path.join(this.dataDir, LATTICE_STORE, 'lattice.sqlite');
      const existingOpenDb = getOpenOrStartingPersistenceDb(this.dataDir);
      if (!existingOpenDb && !fs.existsSync(dbPath)) {
        const reason = `An interrupted SQLite rooms cutover transition (${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}) exists, but ${LATTICE_STORE}/lattice.sqlite is missing. Rooms are left read-only and the transition journal was retained.`;
        this.lastAuthority = {
          backend: 'json',
          authoritativeStore: 'refused-rollback',
          rollbackRefusedReason: reason,
        };
        return { state: emptyRoomState(), unavailable: reason };
      }
      let tempDb: LatticeDb | undefined;
      try {
        const db = existingOpenDb ?? (tempDb = LatticeDb.open(this.dataDir));
        const recovery = recoverInterruptedRoomsCutover(this.dataDir, db);
        if (recovery.outcome === 'refused') {
          this.lastAuthority = {
            backend: 'json',
            authoritativeStore: 'refused-rollback',
            rollbackRefusedReason: recovery.reason,
          };
          return { state: emptyRoomState(), unavailable: recovery.reason };
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const reason = `Could not acquire exclusive SQLite lock to recover interrupted rooms cutover transition (${detail}). Rooms are left read-only and the transition journal was retained.`;
        this.lastAuthority = {
          backend: 'json',
          authoritativeStore: 'refused-rollback',
          rollbackRefusedReason: reason,
        };
        return { state: emptyRoomState(), unavailable: reason };
      } finally {
        if (tempDb) {
          try {
            tempDb.close();
          } catch {
            // Ignore close errors on teardown.
          }
        }
      }
    }
    const markerRead = readAuthorityMarkerFile(this.dataDir);
    if (markerRead.status === 'corrupt') {
      this.lastAuthority = {
        backend: 'json',
        authoritativeStore: 'refused-rollback',
        rollbackRefusedReason: markerRead.reason,
      };
      return { state: emptyRoomState(), unavailable: markerRead.reason };
    }
    if (markerRead.status === 'ok') {
      const m = markerRead.marker;
      if (m.authoritative) {
        const reason = buildRollbackRefusalReason();
        this.lastAuthority = {
          backend: 'json',
          authoritativeStore: 'refused-rollback',
          rollbackRefusedReason: reason,
          ...(m.cutoverSnapshotPath ? { cutoverSnapshotPath: m.cutoverSnapshotPath } : {}),
          ...(m.exportedToJsonAt ? { lastExportAt: m.exportedToJsonAt } : {}),
        };
        return { state: emptyRoomState(), unavailable: reason };
      }
      this.lastAuthority = {
        backend: 'json',
        authoritativeStore: 'legacy-json',
        ...(m.cutoverSnapshotPath ? { cutoverSnapshotPath: m.cutoverSnapshotPath } : {}),
        ...(m.exportedToJsonAt ? { lastExportAt: m.exportedToJsonAt } : {}),
      };
    } else {
      const probed = probeSqliteAuthorityReadOnly(this.dataDir);
      if (probed?.authoritative) {
        const reason = buildRollbackRefusalReason();
        this.lastAuthority = {
          backend: 'json',
          authoritativeStore: 'refused-rollback',
          rollbackRefusedReason: reason,
          ...(probed.marker?.cutoverSnapshotPath ? { cutoverSnapshotPath: probed.marker.cutoverSnapshotPath } : {}),
          ...(probed.marker?.exportedToJsonAt ? { lastExportAt: probed.marker.exportedToJsonAt } : {}),
        };
        return { state: emptyRoomState(), unavailable: reason };
      }
      this.lastAuthority = { backend: 'json', authoritativeStore: 'legacy-json' };
    }

    const loaded = this.loadRaw();
    if (loaded.unavailable && isRoomsSqliteSentinelFile(this.file)) {
      this.lastAuthority = {
        backend: 'json',
        authoritativeStore: 'refused-rollback',
        rollbackRefusedReason: loaded.unavailable,
      };
    }
    return loaded;
  }

  /** Reads and validates `rooms.json` without evaluating the SQLite rollback guard (used for cutover/re-entry import). */
  loadRaw(): RoomStorageLoadResult {
    if (!fs.existsSync(this.file)) return { state: emptyRoomState() };
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (isRoomsSqliteSentinel(value)) {
        return { state: emptyRoomState(), unavailable: buildRollbackRefusalReason() };
      }
      const shaped = Array.isArray(value?.rooms) && Array.isArray(value?.messages) && Array.isArray(value?.deliveries);
      if (value?.schemaVersion === ROOM_SCHEMA && shaped) {
        return { state: { ...emptyRoomState(), ...value, nextSeq: value.nextSeq ?? {} } };
      }
      if (value?.schemaVersion === 1 && shaped) {
        // The schema 1 file stays beside the store, byte for byte, before the first schema 2 write.
        const backup = `${this.file}.v1.bak`;
        try {
          if (!fs.existsSync(backup)) fs.copyFileSync(this.file, backup, fs.constants.COPYFILE_EXCL);
        } catch {
          return {
            state: emptyRoomState(),
            unavailable: 'Shared room data needs a one-time upgrade, but its backup could not be written. It was left untouched; rooms are read-only.',
          };
        }
        return { state: migrateRoomStateV1(value), migrated: true };
      }
      const unavailable = Number(value?.schemaVersion) > ROOM_SCHEMA
        ? NEWER_ROOMS_MSG
        : 'Shared room data has an unknown shape. It was left untouched; rooms are read-only.';
      return { state: emptyRoomState(), unavailable };
    } catch {
      return { state: emptyRoomState(), unavailable: 'Shared room data could not be read. It was left untouched; rooms are read-only.' };
    }
  }

  save(state: RoomState): void {
    if (this.lastAuthority.authoritativeStore === 'refused-rollback') {
      throw coded(this.lastAuthority.rollbackRefusedReason ?? buildRollbackRefusalReason(), 'UNAVAILABLE');
    }
    writeDurable(this.file, JSON.stringify(state));
  }
}

interface RoomStateAux {
  readonly teams: RoomState['teams'];
  readonly tasks: RoomState['tasks'];
  readonly actions: RoomState['actions'];
  readonly activity: RoomState['activity'];
  readonly artifacts: RoomState['artifacts'];
  readonly orchestratorLog?: RoomState['orchestratorLog'];
  readonly orchestratorRequests?: RoomState['orchestratorRequests'];
  readonly deletedTeams?: RoomState['deletedTeams'];
  readonly messageEventFeed?: RoomState['messageEventFeed'];
  readonly messageAttention?: RoomState['messageAttention'];
}

function extractAux(state: RoomState): RoomStateAux {
  return {
    teams: state.teams,
    tasks: state.tasks,
    actions: state.actions,
    activity: state.activity,
    artifacts: state.artifacts,
    ...(state.orchestratorLog !== undefined ? { orchestratorLog: state.orchestratorLog } : {}),
    ...(state.orchestratorRequests !== undefined ? { orchestratorRequests: state.orchestratorRequests } : {}),
    ...(state.deletedTeams !== undefined ? { deletedTeams: state.deletedTeams } : {}),
    ...(state.messageEventFeed !== undefined ? { messageEventFeed: state.messageEventFeed } : {}),
    ...(state.messageAttention !== undefined ? { messageAttention: state.messageAttention } : {}),
  };
}

function readMetaText(raw: DatabaseSync, key: string): string | undefined {
  const row = raw.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value?: string } | undefined;
  return typeof row?.value === 'string' ? row.value : undefined;
}

function writeMetaText(raw: DatabaseSync, key: string, value: string): void {
  raw
    .prepare('INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}

function readDbAuthorityMarker(raw: DatabaseSync): RoomsSqliteAuthorityMarker | undefined {
  const text = readMetaText(raw, META_ROOMS_SQLITE_AUTHORITY_JSON);
  if (!text) return undefined;
  try {
    return parseAuthorityMarker(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function readSqliteUserVersion(raw: DatabaseSync): number {
  return Number((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
}

/**
 * Compatibility-boundary restoration helper for demonstrably uncommitted rooms cutovers.
 * Delegates to the shared monotonic `LatticeDb.restoreSchemaCompatibilityBoundary` helper so
 * both agents and rooms share one tested implementation that removes `'rooms_sqlite'` and
 * restores `schema.json` + `PRAGMA user_version` ONLY when no other v6 authority feature
 * (such as `agents_sqlite`) remains active.
 */
function restoreRoomsSchemaCompatibilityBoundary(
  db: LatticeDb,
  priorMarker: LatticeSchemaMarker | null,
  priorUserVersion: number,
): { readonly compatibilityRestored: boolean; readonly retainedMinReader: number } {
  const res = db.restoreSchemaCompatibilityBoundary({
    removedFeature: 'rooms_sqlite',
    priorMarker,
    priorUserVersion,
  });
  return {
    compatibilityRestored: res.restored,
    retainedMinReader: res.retainedMinReader,
  };
}

/**
 * Safe, idempotent guarded startup recovery for an interrupted SQLite rooms cutover transition
 * (`data/lattice/rooms-cutover-transition.json`). Must run under exclusive `LatticeDb` writer custody.
 * - Case A (completed DB commit + lingering journal): verifies DB authority, cutoverId, sentinel SHA-256,
 *   and schema minReader >= 6; atomically syncs `rooms/sqlite-authority.json` and removes the journal.
 * - Case B (demonstrably uncommitted before/after sentinel write): verifies DB non-authoritative,
 *   `rooms.json` state, and pre-cutover snapshot SHA-256; atomically restores `rooms.json` (or removes
 *   fresh sentinel), clears newly staged `META_ROOMS_STORE_INIT`, restores pre-transition compatibility
 *   boundary when no other v6 authority feature (`agents_sqlite`) is active, and removes the journal.
 * - Case C (ambiguous / corrupt / tampered): fails closed (`{ outcome: 'refused', reason }`) leaving the
 *   transition journal intact.
 */
export function recoverInterruptedRoomsCutover(
  dataDir: string,
  db: LatticeDb,
): RoomsCutoverRecoveryResult {
  const transitionRead = readCutoverTransition(dataDir);
  if (transitionRead.status === 'missing') {
    return { outcome: 'none' };
  }
  if (transitionRead.status === 'corrupt') {
    return { outcome: 'refused', reason: transitionRead.reason };
  }
  if (db.readOnly || db.schemaTooNew) {
    return {
      outcome: 'refused',
      reason: `SQLite database is read-only or schema is too new; refusing interrupted rooms cutover recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
    };
  }

  const transition = transitionRead.record;
  const roomsJsonPath = path.join(dataDir, 'rooms', 'rooms.json');
  const roomsJsonExists = fs.existsSync(roomsJsonPath);
  const roomsJsonBytes = roomsJsonExists ? fs.readFileSync(roomsJsonPath) : undefined;
  const roomsJsonSha = roomsJsonBytes ? sha256Buffer(roomsJsonBytes) : undefined;
  const sentinelInfo = roomsJsonExists ? readRoomsSqliteSentinel(roomsJsonPath) : undefined;

  const dbInitialized = readMetaText(db.rawDb, META_ROOMS_STORE_INIT) === '1';
  const dbAuthFlag = readMetaText(db.rawDb, META_ROOMS_SQLITE_AUTHORITATIVE) === '1';
  const dbAuthJsonRaw = readMetaText(db.rawDb, META_ROOMS_SQLITE_AUTHORITY_JSON);
  const dbMarker = readDbAuthorityMarker(db.rawDb);
  if (dbAuthJsonRaw !== undefined && !dbMarker) {
    return {
      outcome: 'refused',
      reason: `SQLite rooms authority metadata (rooms_sqlite:authority) is invalid during interrupted cutover recovery; retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
    };
  }

  const fileRead = readAuthorityMarkerFile(dataDir);
  if (fileRead.status === 'corrupt') {
    return { outcome: 'refused', reason: fileRead.reason };
  }
  const fileMarker = fileRead.status === 'ok' ? fileRead.marker : undefined;
  let schemaMarker: LatticeSchemaMarker | undefined;
  try {
    schemaMarker = readLatticeSchemaMarker(dataDir);
  } catch (err) {
    return {
      outcome: 'refused',
      reason: `Lattice schema marker (${LATTICE_STORE}/schema.json) is unreadable during interrupted rooms cutover recovery (${err instanceof Error ? err.message : String(err)}); retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
    };
  }

  const dbAuthoritative = dbAuthFlag || dbMarker?.authoritative === true;

  // Case A: Completed DB commit + lingering journal.
  if (dbAuthoritative) {
    if (!dbAuthFlag || !dbMarker || dbMarker.authoritative !== true || !dbInitialized) {
      return {
        outcome: 'refused',
        reason: `SQLite rooms authority metadata is incomplete after interrupted cutover (${transition.cutoverId}); retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
    if (dbMarker.cutoverId !== transition.cutoverId) {
      return {
        outcome: 'refused',
        reason: `SQLite rooms cutoverId (${dbMarker.cutoverId ?? 'none'}) disagrees with transition journal (${transition.cutoverId}); refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
    if (!roomsJsonExists || !sentinelInfo || !dbMarker.sentinelSha256 || roomsJsonSha !== dbMarker.sentinelSha256) {
      return {
        outcome: 'refused',
        reason: `Committed SQLite rooms cutover (${transition.cutoverId}) does not match the rooms.json sentinel SHA-256 on disk; refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
    if (sentinelInfo.cutoverId !== undefined && sentinelInfo.cutoverId !== dbMarker.cutoverId) {
      return {
        outcome: 'refused',
        reason: `rooms.json sentinel cutoverId (${sentinelInfo.cutoverId}) disagrees with committed SQLite authority (${dbMarker.cutoverId}); refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
    if (transition.sentinelSha256 && dbMarker.sentinelSha256 !== transition.sentinelSha256) {
      return {
        outcome: 'refused',
        reason: `Committed SQLite sentinel SHA-256 disagrees with transition journal (${transition.cutoverId}); refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
    if (!schemaMarker || schemaMarker.ignoredByOlder || schemaMarker.minReader < LATTICE_AUTHORITY_MIN_READER) {
      return {
        outcome: 'refused',
        reason: `Committed SQLite rooms cutover (${transition.cutoverId}) lacks the required schema.json minReader >= ${LATTICE_AUTHORITY_MIN_READER} fence; refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
    if (readSqliteUserVersion(db.rawDb) < LATTICE_AUTHORITY_MIN_READER) {
      return {
        outcome: 'refused',
        reason: `Committed SQLite rooms cutover (${transition.cutoverId}) lacks the required SQLite user_version >= ${LATTICE_AUTHORITY_MIN_READER} fence; refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
    if (fileMarker?.authoritative === true && !doRoomsCutoverMarkersMatch(dbMarker, fileMarker)) {
      return {
        outcome: 'refused',
        reason: `Existing rooms/sqlite-authority.json disagrees with committed SQLite authority (${transition.cutoverId}); refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }

    writeAuthorityMarkerFile(dataDir, dbMarker);
    fs.rmSync(cutoverTransitionPath(dataDir), { force: true });
    return { outcome: 'completed', cutoverId: transition.cutoverId };
  }

  // Case B: Demonstrably uncommitted (crash before OR after sentinel write, BEFORE DB commit).
  if (transition.state === 'committed') {
    return {
      outcome: 'refused',
      reason: `Transition journal (${transition.cutoverId}) claims state=committed, but lattice.sqlite is not authoritative; refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
    };
  }
  if (fileMarker?.authoritative === true) {
    return {
      outcome: 'refused',
      reason: `rooms/sqlite-authority.json claims authoritative=true while lattice.sqlite is uncommitted for transition (${transition.cutoverId}); refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
    };
  }

  const matchesPreCutover =
    transition.hadPreCutoverFile
    && roomsJsonExists
    && typeof transition.preCutoverSha256 === 'string'
    && roomsJsonSha === transition.preCutoverSha256;
  const matchesMissingFresh = !transition.hadPreCutoverFile && !roomsJsonExists;
  const matchesExpectedSentinel =
    roomsJsonExists
    && sentinelInfo !== undefined
    && typeof transition.sentinelSha256 === 'string'
    && roomsJsonSha === transition.sentinelSha256
    && (sentinelInfo.cutoverId === undefined || sentinelInfo.cutoverId === transition.cutoverId);

  if (!matchesPreCutover && !matchesMissingFresh && !matchesExpectedSentinel) {
    return {
      outcome: 'refused',
      reason: `rooms/rooms.json does not match pre-cutover state or expected sentinel SHA-256 for uncommitted transition (${transition.cutoverId}); refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
    };
  }

  let verifiedSnapshotBytes: Buffer | undefined;
  if (transition.hadPreCutoverFile) {
    if (!transition.cutoverSnapshotPath || !transition.preCutoverSha256) {
      return {
        outcome: 'refused',
        reason: `Uncommitted transition (${transition.cutoverId}) is missing pre-cutover snapshot metadata; refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
    if (!fs.existsSync(transition.cutoverSnapshotPath)) {
      return {
        outcome: 'refused',
        reason: `Pre-cutover rooms snapshot (${transition.cutoverSnapshotPath}) is missing for uncommitted transition (${transition.cutoverId}); refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
    try {
      const snapBytes = fs.readFileSync(transition.cutoverSnapshotPath);
      if (sha256Buffer(snapBytes) !== transition.preCutoverSha256) {
        return {
          outcome: 'refused',
          reason: `Pre-cutover rooms snapshot (${transition.cutoverSnapshotPath}) failed SHA-256 verification for uncommitted transition (${transition.cutoverId}); refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
        };
      }
      verifiedSnapshotBytes = snapBytes;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        outcome: 'refused',
        reason: `Could not read pre-cutover rooms snapshot (${transition.cutoverSnapshotPath}) (${detail}); refusing recovery and retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
  }

  // Atomically restore rooms.json from verified snapshot (or remove fresh sentinel) and verify on disk.
  if (transition.hadPreCutoverFile) {
    if (!roomsJsonExists || roomsJsonSha !== transition.preCutoverSha256) {
      writeFileDurable(roomsJsonPath, verifiedSnapshotBytes!);
      const restoredSha = sha256Buffer(fs.readFileSync(roomsJsonPath));
      if (restoredSha !== transition.preCutoverSha256) {
        return {
          outcome: 'refused',
          reason: `Restored rooms/rooms.json failed SHA-256 verification during uncommitted transition recovery (${transition.cutoverId}); retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
        };
      }
    }
  } else if (roomsJsonExists) {
    fs.rmSync(roomsJsonPath, { force: true });
    if (fs.existsSync(roomsJsonPath)) {
      return {
        outcome: 'refused',
        reason: `Could not remove fresh sentinel rooms/rooms.json during uncommitted transition recovery (${transition.cutoverId}); retaining ${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}.`,
      };
    }
  }

  // Clear uncommitted META_ROOMS_STORE_INIT if newly staged by this uncommitted attempt.
  if (transition.hadPriorStoreInit === false || (transition.hadPriorStoreInit === undefined && !dbMarker)) {
    db.transaction((raw) => {
      raw.prepare('DELETE FROM metadata WHERE key = ?').run(META_ROOMS_STORE_INIT);
    });
  }

  const { compatibilityRestored, retainedMinReader } = restoreRoomsSchemaCompatibilityBoundary(
    db,
    transition.priorSchemaMarker,
    transition.priorUserVersion,
  );

  fs.rmSync(cutoverTransitionPath(dataDir), { force: true });
  return {
    outcome: 'undone',
    cutoverId: transition.cutoverId,
    compatibilityRestored,
    retainedMinReader,
  };
}

function checkSqliteRoomSchemaVersion(raw: DatabaseSync): string | undefined {
  const rawVersion = readMetaText(raw, META_ROOM_SCHEMA_VERSION);
  if (rawVersion === undefined) return undefined;
  const parsed = Number(rawVersion);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return 'Shared room data has an unknown shape. It was left untouched; rooms are read-only.';
  }
  if (parsed > ROOM_SCHEMA) {
    return NEWER_ROOMS_MSG;
  }
  return undefined;
}

function loadFullRoomStateFromSqlite(db: LatticeDb): { readonly state: RoomState; readonly auxHash?: string } {
  const relational = loadLegacyRoomsStateFromSqlite(db);
  const auxRaw = readMetaText(db.rawDb, META_ROOMS_STORE_AUX);
  let aux: Partial<RoomStateAux> = {};
  let auxHash: string | undefined;
  if (auxRaw) {
    aux = JSON.parse(auxRaw) as Partial<RoomStateAux>;
    auxHash = createHash('sha256').update(auxRaw, 'utf8').digest('hex');
  }

  const state: RoomState = {
    ...emptyRoomState(),
    schemaVersion: ROOM_SCHEMA,
    rooms: relational.rooms.map((r) => ({ ...r, key: r.key ?? '' })),
    messages: [...relational.messages],
    deliveries: [...relational.deliveries],
    nextSeq: { ...relational.nextSeq },
    teams: Array.isArray(aux.teams) ? aux.teams : [],
    tasks: Array.isArray(aux.tasks) ? aux.tasks : [],
    actions: Array.isArray(aux.actions) ? aux.actions : [],
    activity: Array.isArray(aux.activity) ? aux.activity : [],
    artifacts: Array.isArray(aux.artifacts) ? aux.artifacts : [],
    ...(aux.orchestratorLog !== undefined ? { orchestratorLog: aux.orchestratorLog } : {}),
    ...(aux.orchestratorRequests !== undefined ? { orchestratorRequests: aux.orchestratorRequests } : {}),
    ...(aux.deletedTeams !== undefined ? { deletedTeams: aux.deletedTeams } : {}),
    ...(aux.messageEventFeed !== undefined ? { messageEventFeed: aux.messageEventFeed } : {}),
    ...(aux.messageAttention !== undefined ? { messageAttention: aux.messageAttention } : {}),
  };
  return { state, auxHash };
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const child = (value as Record<string, unknown>)[key];
    if (child !== undefined) {
      out[key] = canonicalizeValue(child);
    }
  }
  return out;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function normalizeRoomForParity(room: StoredRoom): Record<string, unknown> {
  return {
    id: room.id,
    key: room.key ?? '',
    version: room.version,
    title: room.title,
    cwd: room.cwd,
    ...(room.projectId ? { projectId: room.projectId } : {}),
    ...(room.teamId ? { teamId: room.teamId } : {}),
    participants: room.participants,
    defaultRecipients: room.defaultRecipients,
    ...(room.ordering ? { ordering: room.ordering } : {}),
    ...(room.floor ? { floor: room.floor } : {}),
    ...(room.openTurns !== undefined ? { openTurns: room.openTurns } : {}),
    revision: room.revision,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    ...(room.archivedAt ? { archivedAt: room.archivedAt } : {}),
  };
}

function normalizeMessageForParity(msg: RoomMessage): Record<string, unknown> {
  const { externalMentions, attachments, ...rest } = msg;
  return {
    ...rest,
    ...(externalMentions?.length ? { externalMentions } : {}),
    ...(attachments?.length ? { attachments } : {}),
  };
}

function normalizeDeliveryForParity(delivery: RoomDelivery): Record<string, unknown> {
  const { runtime: _runtime, ...stored } = delivery;
  return stored;
}

/**
 * Verifies full delivery-inclusive parity between an expected `RoomState` and the SQLite store in `db`:
 * - Bidirectional relational comparison (`conversations`, `room_shadow_meta`, `messages`) via `compareRoomsWithShadow`.
 * - Semantic + `turn_reservations` alignment via `verifyRoomsSemanticEquivalence`.
 * - Field-for-field canonical equality on rooms (including participant rosters), messages, ALL deliveries,
 *   `nextSeq`, teams, tasks, actions, activity, artifacts, orchestrator state, and event/attention feeds.
 */
export function verifyFullRoomsParity(expected: RoomState, db: LatticeDb): FullRoomsParityReport {
  const shadowCmp = compareRoomsWithShadow(db, expected);
  const semantic = verifyRoomsSemanticEquivalence(expected, db);
  const { state: actual } = loadFullRoomStateFromSqlite(db);

  const expectedRooms = new Map(expected.rooms.map((r) => [r.id, r]));
  const actualRooms = new Map(actual.rooms.map((r) => [r.id, r]));
  const missingRoomsSet = new Set(shadowCmp.missingInShadowRooms);
  const extraRoomsSet = new Set(shadowCmp.extraInShadowRooms);
  const mismatchedRooms: string[] = [];

  for (const [id, expRoom] of expectedRooms) {
    const actRoom = actualRooms.get(id);
    if (!actRoom) {
      missingRoomsSet.add(id);
      continue;
    }
    if (canonicalJson(normalizeRoomForParity(expRoom)) !== canonicalJson(normalizeRoomForParity(actRoom))) {
      mismatchedRooms.push(id);
    }
  }
  for (const id of actualRooms.keys()) {
    if (!expectedRooms.has(id)) extraRoomsSet.add(id);
  }

  const expectedMsgs = new Map(expected.messages.map((m) => [`${m.roomId}\0${m.seq}`, m]));
  const actualMsgs = new Map(actual.messages.map((m) => [`${m.roomId}\0${m.seq}`, m]));
  const missingMsgMap = new Map(shadowCmp.missingInShadowMessages.map((m) => [`${m.roomId}\0${m.seq}`, m]));
  const extraMsgMap = new Map(shadowCmp.extraInShadowMessages.map((m) => [`${m.roomId}\0${m.seq}`, m]));
  const mismatchedMessages = [...shadowCmp.mismatchedMessages];
  const existingMsgMismatchKeys = new Set(mismatchedMessages.map((m) => `${m.roomId}\0${m.seq}`));

  for (const [key, expMsg] of expectedMsgs) {
    const actMsg = actualMsgs.get(key);
    if (!actMsg) {
      missingMsgMap.set(key, { roomId: expMsg.roomId, seq: expMsg.seq });
      continue;
    }
    if (!existingMsgMismatchKeys.has(key) && canonicalJson(normalizeMessageForParity(expMsg)) !== canonicalJson(normalizeMessageForParity(actMsg))) {
      mismatchedMessages.push({ roomId: expMsg.roomId, seq: expMsg.seq, field: 'record' });
    }
  }
  for (const [key, actMsg] of actualMsgs) {
    if (!expectedMsgs.has(key)) {
      extraMsgMap.set(key, { roomId: actMsg.roomId, seq: actMsg.seq });
    }
  }

  const expectedDeliveries = new Map(expected.deliveries.map((d) => [d.id, d]));
  const actualDeliveries = new Map(actual.deliveries.map((d) => [d.id, d]));
  const missingDeliveries: string[] = [];
  const extraDeliveries: string[] = [];
  const mismatchedDeliveries: string[] = [];

  for (const [id, expDeliv] of expectedDeliveries) {
    const actDeliv = actualDeliveries.get(id);
    if (!actDeliv) {
      missingDeliveries.push(id);
      continue;
    }
    if (canonicalJson(normalizeDeliveryForParity(expDeliv)) !== canonicalJson(normalizeDeliveryForParity(actDeliv))) {
      mismatchedDeliveries.push(id);
    }
  }
  for (const id of actualDeliveries.keys()) {
    if (!expectedDeliveries.has(id)) extraDeliveries.push(id);
  }

  const nextSeqRoomIds = new Set<string>([
    ...expectedRooms.keys(),
    ...actualRooms.keys(),
    ...Object.keys(expected.nextSeq ?? {}),
    ...Object.keys(actual.nextSeq ?? {}),
  ]);
  const mismatchedNextSeq: string[] = [];
  for (const roomId of nextSeqRoomIds) {
    const expSeq = expected.nextSeq?.[roomId] ?? 1;
    const actSeq = actual.nextSeq?.[roomId] ?? 1;
    if (expSeq !== actSeq) mismatchedNextSeq.push(roomId);
  }

  const expAux = extractAux(expected);
  const actAux = extractAux(actual);
  const mismatchedAux: string[] = [];
  const auxKeys: Array<keyof RoomStateAux> = [
    'teams',
    'tasks',
    'actions',
    'activity',
    'artifacts',
    'orchestratorLog',
    'orchestratorRequests',
    'deletedTeams',
    'messageEventFeed',
    'messageAttention',
  ];
  for (const key of auxKeys) {
    if (canonicalJson(expAux[key]) !== canonicalJson(actAux[key])) {
      mismatchedAux.push(key);
    }
  }

  const missingRooms = [...missingRoomsSet].sort();
  const extraRooms = [...extraRoomsSet].sort();
  mismatchedRooms.sort();
  const missingMessages = [...missingMsgMap.values()].sort((a, b) => a.roomId.localeCompare(b.roomId) || a.seq - b.seq);
  const extraMessages = [...extraMsgMap.values()].sort((a, b) => a.roomId.localeCompare(b.roomId) || a.seq - b.seq);
  mismatchedMessages.sort((a, b) => a.roomId.localeCompare(b.roomId) || a.seq - b.seq || a.field.localeCompare(b.field));
  missingDeliveries.sort();
  extraDeliveries.sort();
  mismatchedDeliveries.sort();
  mismatchedNextSeq.sort();
  mismatchedAux.sort();

  const equivalent =
    shadowCmp.equivalent
    && semantic.equivalent
    && missingRooms.length === 0
    && extraRooms.length === 0
    && mismatchedRooms.length === 0
    && missingMessages.length === 0
    && extraMessages.length === 0
    && mismatchedMessages.length === 0
    && missingDeliveries.length === 0
    && extraDeliveries.length === 0
    && mismatchedDeliveries.length === 0
    && mismatchedNextSeq.length === 0
    && mismatchedAux.length === 0;

  return {
    equivalent,
    checkedRooms: expected.rooms.length,
    checkedMessages: expected.messages.length,
    checkedDeliveries: expected.deliveries.length,
    checkedTeams: expected.teams.length,
    checkedTasks: expected.tasks.length,
    missingRooms,
    extraRooms,
    mismatchedRooms,
    missingMessages,
    extraMessages,
    mismatchedMessages,
    missingDeliveries,
    extraDeliveries,
    mismatchedDeliveries,
    mismatchedNextSeq,
    mismatchedAux,
    semanticMismatches: semantic.mismatches,
  };
}

function summarizeParityFailure(report: FullRoomsParityReport): string {
  const parts: string[] = [];
  if (report.missingRooms.length) parts.push(`${report.missingRooms.length} missing rooms`);
  if (report.extraRooms.length) parts.push(`${report.extraRooms.length} extra rooms`);
  if (report.mismatchedRooms.length) parts.push(`${report.mismatchedRooms.length} mismatched rooms`);
  if (report.missingMessages.length) parts.push(`${report.missingMessages.length} missing messages`);
  if (report.extraMessages.length) parts.push(`${report.extraMessages.length} extra messages`);
  if (report.mismatchedMessages.length) parts.push(`${report.mismatchedMessages.length} mismatched messages`);
  if (report.missingDeliveries.length) parts.push(`${report.missingDeliveries.length} missing deliveries`);
  if (report.extraDeliveries.length) parts.push(`${report.extraDeliveries.length} extra deliveries`);
  if (report.mismatchedDeliveries.length) parts.push(`${report.mismatchedDeliveries.length} mismatched deliveries`);
  if (report.mismatchedNextSeq.length) parts.push(`${report.mismatchedNextSeq.length} nextSeq mismatches`);
  if (report.mismatchedAux.length) parts.push(`aux drift: ${report.mismatchedAux.join(', ')}`);
  if (report.semanticMismatches.length) parts.push(`${report.semanticMismatches.length} semantic mismatches`);
  return parts.join(', ') || 'parity mismatch';
}

export interface SqliteRoomStorageOptions {
  readonly dataDir: string;
  readonly db?: LatticeDb | (() => LatticeDb | undefined);
  readonly now?: () => Date;
  readonly onBeforeSentinelWrite?: (roomsJsonPath: string) => void;
  readonly onAfterSentinelBeforeDbCommit?: (roomsJsonPath: string) => void;
  readonly onAfterDbCommitBeforeJournalRemove?: (roomsJsonPath: string) => void;
}

/**
 * SQLite-backed `RoomStorage` implementation atop `LatticeDb`.
 * - Persists rooms, messages, and deliveries in SQLite relational tables (`conversations`,
 *   `room_shadow_meta`, `messages`, `turn_reservations`) via incremental sync with row deletes.
 * - Persists team/auxiliary `RoomState` collections, `room_schema_version`, and durable authority
 *   markers in SQLite `metadata` within the same transaction, plus `data/rooms/sqlite-authority.json`.
 * - Marks `rooms_sqlite` via `db.markSqliteOnlyFeature('rooms_sqlite')` and writes + verifies the
 *   `rooms.json` older-build sentinel BEFORE committing authoritative SQLite room writes.
 * - Uses an attached shared `LatticeDb` handle or any open process-local `LatticePersistenceOwner`
 *   before falling back to a short-lived standalone `LatticeDb` handle.
 */
export class SqliteRoomStorage implements RoomStorage {
  readonly backend = 'sqlite' as const;
  private readonly dataDir: string;
  private readonly now: () => Date;
  private readonly onBeforeSentinelWrite?: (roomsJsonPath: string) => void;
  private readonly onAfterSentinelBeforeDbCommit?: (roomsJsonPath: string) => void;
  private readonly onAfterDbCommitBeforeJournalRemove?: (roomsJsonPath: string) => void;
  private sharedDbGetter?: () => LatticeDb | undefined;
  private lastAuxHash?: string;
  private currentMarker?: RoomsSqliteAuthorityMarker;
  private loadUnavailable?: string;
  private lastAuthority: RoomsAuthoritySummary = { backend: 'sqlite', authoritativeStore: 'sqlite' };
  private readonly markedSqliteOnlyDbs = new WeakSet<LatticeDb>();

  constructor(options: SqliteRoomStorageOptions) {
    this.dataDir = options.dataDir;
    this.now = options.now ?? (() => new Date());
    this.onBeforeSentinelWrite = options.onBeforeSentinelWrite;
    this.onAfterSentinelBeforeDbCommit = options.onAfterSentinelBeforeDbCommit;
    this.onAfterDbCommitBeforeJournalRemove = options.onAfterDbCommitBeforeJournalRemove;
    this.sharedDbGetter = typeof options.db === 'function' ? options.db : options.db ? () => options.db as LatticeDb : undefined;
  }

  authoritySummary(): RoomsAuthoritySummary {
    return { ...this.lastAuthority };
  }

  attachSharedDb(getDb: (() => LatticeDb | undefined) | undefined): void {
    this.sharedDbGetter = getDb;
  }

  releaseStandaloneDb(): void {
    // Standalone operations open/close their handle inside withDb(); nothing retained to release.
  }

  private withDb<T>(work: (db: LatticeDb) => T): T {
    const shared = this.sharedDbGetter?.();
    if (shared) {
      return work(shared);
    }
    const openOrStartingDb = getOpenOrStartingPersistenceDb(this.dataDir);
    if (openOrStartingDb) {
      return work(openOrStartingDb);
    }
    const opened = LatticeDb.open(this.dataDir);
    try {
      return work(opened);
    } finally {
      try {
        opened.close();
      } catch {
        // Ignore close errors on teardown.
      }
    }
  }

  private syncAuthoritySummary(marker?: RoomsSqliteAuthorityMarker): void {
    this.lastAuthority = {
      backend: 'sqlite',
      authoritativeStore: 'sqlite',
      ...(marker?.cutoverSnapshotPath ? { cutoverSnapshotPath: marker.cutoverSnapshotPath } : {}),
      ...(marker?.exportedToJsonAt ? { lastExportAt: marker.exportedToJsonAt } : {}),
    };
  }

  private resolveExistingMarker(raw: DatabaseSync): RoomsSqliteAuthorityMarker | undefined {
    const dbMarker = readDbAuthorityMarker(raw);
    const fileRead = readAuthorityMarkerFile(this.dataDir);
    const fileMarker = fileRead.status === 'ok' ? fileRead.marker : undefined;
    if (dbMarker && fileMarker) {
      return fileMarker.updatedAt > dbMarker.updatedAt ? fileMarker : dbMarker;
    }
    return fileMarker ?? dbMarker ?? this.currentMarker;
  }

  load(): RoomStorageLoadResult {
    this.loadUnavailable = undefined;
    const failClosed = (unavailable: string): RoomStorageLoadResult => {
      this.loadUnavailable = unavailable;
      return { state: emptyRoomState(), unavailable };
    };

    try {
      // Inspect filesystem authority signals BEFORE opening/creating lattice.sqlite so a deleted DB
      // after cutover never silently creates a fresh empty database and reseeds stale JSON.
      const transitionRead = readCutoverTransition(this.dataDir);
      if (transitionRead.status === 'corrupt') {
        return failClosed(transitionRead.reason);
      }

      const legacyFile = path.join(this.dataDir, 'rooms', 'rooms.json');
      const hasAttachedDb = Boolean(this.sharedDbGetter?.() ?? getOpenOrStartingPersistenceDb(this.dataDir));
      const dbPath = path.join(this.dataDir, LATTICE_STORE, 'lattice.sqlite');

      if (transitionRead.status === 'ok' && !hasAttachedDb && !fs.existsSync(dbPath)) {
        return failClosed(
          `An interrupted SQLite rooms cutover transition (${LATTICE_STORE}/${ROOMS_CUTOVER_TRANSITION_FILE}) exists, but ${LATTICE_STORE}/lattice.sqlite is missing. Rooms are left read-only and the transition journal was retained.`,
        );
      }

      if (transitionRead.status === 'missing') {
        const preFileRead = readAuthorityMarkerFile(this.dataDir);
        if (preFileRead.status === 'corrupt') {
          return failClosed(preFileRead.reason);
        }
        const preFileMarker = preFileRead.status === 'ok' ? preFileRead.marker : undefined;
        const preLegacyIsSentinel = fs.existsSync(legacyFile) && isRoomsSqliteSentinelFile(legacyFile);
        if (!hasAttachedDb && !fs.existsSync(dbPath) && (preFileMarker?.authoritative === true || preLegacyIsSentinel)) {
          return failClosed(
            'SQLite rooms authority is recorded on disk (rooms/sqlite-authority.json or rooms.json sentinel), but lattice/lattice.sqlite is missing. Rooms are left read-only and will not silently reseed from stale or empty data.',
          );
        }
      }

      return this.withDb((db) => {
        if (db.schemaTooNew) {
          return failClosed(NEWER_ROOMS_MSG);
        }

        if (transitionRead.status === 'ok') {
          const recovery = recoverInterruptedRoomsCutover(this.dataDir, db);
          if (recovery.outcome === 'refused') {
            return failClosed(recovery.reason);
          }
        }

        const fileRead = readAuthorityMarkerFile(this.dataDir);
        if (fileRead.status === 'corrupt') {
          return failClosed(fileRead.reason);
        }
        const fileMarker = fileRead.status === 'ok' ? fileRead.marker : undefined;
        const legacyExists = fs.existsSync(legacyFile);
        const legacyIsSentinel = legacyExists && isRoomsSqliteSentinelFile(legacyFile);

        const schemaProblem = checkSqliteRoomSchemaVersion(db.rawDb);
        if (schemaProblem) {
          return failClosed(schemaProblem);
        }

        const initialized = readMetaText(db.rawDb, META_ROOMS_STORE_INIT) === '1';
        const dbAuthFlag = readMetaText(db.rawDb, META_ROOMS_SQLITE_AUTHORITATIVE) === '1';
        const dbAuthJsonRaw = readMetaText(db.rawDb, META_ROOMS_SQLITE_AUTHORITY_JSON);
        const dbMarker = readDbAuthorityMarker(db.rawDb);
        if (dbAuthJsonRaw !== undefined && !dbMarker) {
          return failClosed('SQLite rooms authority metadata (rooms_sqlite:authority) is invalid. Rooms are left read-only until repaired.');
        }
        const dbAuthoritative = dbAuthFlag || dbMarker?.authoritative === true;

        // O-1: Missing, replaced, empty, or pre-cutover DB when disk signals indicate SQLite cutover.
        if ((fileMarker?.authoritative === true || legacyIsSentinel) && (!initialized || !dbAuthoritative)) {
          return failClosed(
            'SQLite rooms authority is recorded on disk (rooms/sqlite-authority.json or rooms.json sentinel), but lattice/lattice.sqlite is uninitialized or non-authoritative (missing or replaced database). Rooms are left read-only and will not silently reseed from stale or empty data.',
          );
        }

        // BA-R2-1 & Section 42: When SQLite says authoritative on ON reopen, verify rooms.json sentinel AND
        // sqlite-authority.json bind cleanly to the same immutable cutover identity (cutoverId, tookAuthorityAt, sentinelSha256).
        if (dbAuthoritative) {
          if (!initialized) {
            return failClosed(
              'SQLite rooms authority is marked active in lattice/lattice.sqlite, but rooms_store:initialized is missing. Rooms are left read-only until repaired.',
            );
          }
          if (!legacyExists || !legacyIsSentinel) {
            return failClosed(
              'SQLite rooms authority is active in lattice/lattice.sqlite, but rooms/rooms.json is missing its older-build sentinel fence (absent or non-sentinel file). Rooms are left read-only so writes cannot proceed without an older-build fence.',
            );
          }
          if (fileRead.status !== 'ok' || !fileMarker?.authoritative) {
            return failClosed(
              'SQLite rooms authority is active in lattice/lattice.sqlite, but rooms/sqlite-authority.json is missing or disagrees. Rooms are left read-only until authority state is reconciled.',
            );
          }
          if (!doRoomsCutoverMarkersMatch(dbMarker, fileMarker)) {
            return failClosed(
              'SQLite rooms authority markers (lattice.sqlite vs rooms/sqlite-authority.json) disagree on cutover identity, timestamp, or sentinel SHA-256. Rooms are left read-only until reconciled.',
            );
          }
          const expectedSentinelSha = dbMarker?.sentinelSha256 ?? fileMarker.sentinelSha256;
          if (expectedSentinelSha) {
            const actualSentinelSha = sha256Buffer(fs.readFileSync(legacyFile));
            if (actualSentinelSha !== expectedSentinelSha) {
              return failClosed(
                'rooms/rooms.json sentinel SHA-256 does not match the recorded SQLite authority sentinel. Rooms are left read-only so writes cannot proceed with a tampered fence.',
              );
            }
          }
          const sentinelInfo = readRoomsSqliteSentinel(legacyFile);
          if (dbMarker?.cutoverId && sentinelInfo?.cutoverId && sentinelInfo.cutoverId !== dbMarker.cutoverId) {
            return failClosed(
              'rooms/rooms.json sentinel cutoverId does not match the recorded SQLite authority cutoverId. Rooms are left read-only until reconciled.',
            );
          }
        }

        const marker = this.resolveExistingMarker(db.rawDb);
        this.currentMarker = marker;
        this.syncAuthoritySummary(marker);

        // Re-entry after a verified export where newer writes happened to rooms.json while OFF.
        const exportedSha = marker && !marker.authoritative ? marker.exportedJsonSha256 : undefined;
        let newerJsonAfterExport = false;
        if (exportedSha && legacyExists && !legacyIsSentinel) {
          const currentJsonSha = sha256Buffer(fs.readFileSync(legacyFile));
          if (currentJsonSha !== exportedSha) {
            newerJsonAfterExport = true;
          }
        }

        if ((!initialized && legacyExists && !legacyIsSentinel) || newerJsonAfterExport) {
          const loaded = new JsonRoomStorage(this.dataDir).loadRaw();
          if (loaded.unavailable) {
            return failClosed(loaded.unavailable);
          }
          if (!db.readOnly) {
            const cutoverSnapshot = takeBoundedAtomicRoomsBackup(
              legacyFile,
              'pre-sqlite-cutover',
              MAX_CUTOVER_SNAPSHOTS,
              marker?.cutoverSnapshotPath,
              marker?.cutoverSourceSha256,
            );
            this.writeInDb(db, loaded.state, {
              cutoverSnapshot,
              forceSync: newerJsonAfterExport,
              verifyImportParity: true,
            });
          }
          return loaded;
        }

        if (!initialized) {
          // Check if shadow tables already hold rooms (e.g. from prior shadow mirroring).
          const existingMeta = db.rawDb
            .prepare('SELECT COUNT(*) AS cnt FROM room_shadow_meta WHERE legacy_room_id IS NOT NULL')
            .get() as { cnt: number };
          if (Number(existingMeta.cnt) === 0) {
            return { state: emptyRoomState() };
          }
        }

        const { state, auxHash } = loadFullRoomStateFromSqlite(db);
        if (auxHash !== undefined) {
          this.lastAuxHash = auxHash;
        }
        return { state };
      });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
      if ((code === 'IMPORT_VERIFICATION_FAILED' || code === 'CUTOVER_FENCE_FAILED') && error instanceof Error) {
        return failClosed(error.message);
      }
      return failClosed('Shared room data could not be read from SQLite. It was left untouched; rooms are read-only.');
    }
  }

  save(state: RoomState): void {
    this.withDb((db) => this.writeInDb(db, state));
  }

  private writeInDb(
    db: LatticeDb,
    state: RoomState,
    opts?: {
      readonly cutoverSnapshot?: { readonly path: string; readonly sha256: string };
      readonly forceSync?: boolean;
      readonly verifyImportParity?: boolean;
      readonly onBeforeSentinelWrite?: (roomsJsonPath: string) => void;
      readonly onAfterSentinelBeforeDbCommit?: (roomsJsonPath: string) => void;
      readonly onAfterDbCommitBeforeJournalRemove?: (roomsJsonPath: string) => void;
    },
  ): void {
    if (this.loadUnavailable) {
      throw coded(this.loadUnavailable, 'UNAVAILABLE');
    }
    if (db.readOnly || db.schemaTooNew) {
      throw coded('Shared rooms SQLite store is read-only.', 'UNAVAILABLE');
    }

    const schemaProblem = checkSqliteRoomSchemaVersion(db.rawDb);
    if (schemaProblem) {
      throw coded(schemaProblem, 'UNAVAILABLE');
    }

    const dbAuthoritative = readMetaText(db.rawDb, META_ROOMS_SQLITE_AUTHORITATIVE) === '1';
    const existingMarker = this.resolveExistingMarker(db.rawDb);
    const takingAuthority = !existingMarker || !existingMarker.authoritative || !dbAuthoritative;
    const deferAuthorityCommit = Boolean(opts?.verifyImportParity);
    const nowIso = this.now().toISOString();
    const auxJson = JSON.stringify(extractAux(state));
    const auxHash = createHash('sha256').update(auxJson, 'utf8').digest('hex');

    // Steady-state write once SQLite is already authoritative: preserve B1.5 zero-touch invariant on rooms.json,
    // and keep steady-state commits inside ONE SQLite transaction without rewriting rooms/sqlite-authority.json
    // (which carries immutable cutover identity written only on authority transitions: cutover, recovery, and export).
    if (!takingAuthority && !deferAuthorityCommit) {
      if (!this.markedSqliteOnlyDbs.has(db)) {
        db.markSqliteOnlyFeature('rooms_sqlite');
        this.markedSqliteOnlyDbs.add(db);
      }
      const nextMarker: RoomsSqliteAuthorityMarker = {
        version: 1,
        authoritative: true,
        ...(existingMarker.cutoverId ? { cutoverId: existingMarker.cutoverId } : {}),
        tookAuthorityAt: existingMarker.tookAuthorityAt,
        updatedAt: nowIso,
        ...(existingMarker.cutoverSnapshotPath ? { cutoverSnapshotPath: existingMarker.cutoverSnapshotPath } : {}),
        ...(existingMarker.cutoverSourceSha256 ? { cutoverSourceSha256: existingMarker.cutoverSourceSha256 } : {}),
        ...(existingMarker.sentinelSha256 ? { sentinelSha256: existingMarker.sentinelSha256 } : {}),
        lastSqliteCommitAt: nowIso,
        ...(existingMarker.exportedToJsonAt ? { exportedToJsonAt: existingMarker.exportedToJsonAt } : {}),
      };
      let auxWrittenInTx = false;
      const writeAux = (raw: DatabaseSync) => {
        writeMetaText(raw, META_ROOMS_STORE_INIT, '1');
        writeMetaText(raw, META_ROOM_SCHEMA_VERSION, String(ROOM_SCHEMA));
        writeMetaText(raw, META_ROOMS_SQLITE_AUTHORITATIVE, '1');
        writeMetaText(raw, META_ROOMS_SQLITE_AUTHORITY_JSON, JSON.stringify(nextMarker));
        if (opts?.forceSync || this.lastAuxHash !== auxHash) {
          writeMetaText(raw, META_ROOMS_STORE_AUX, auxJson);
        }
        auxWrittenInTx = true;
      };
      const summary = importLegacyRoomsState(db, state, {
        sourcePath: 'rooms/sqlite',
        incremental: !opts?.forceSync,
        force: Boolean(opts?.forceSync),
        takeFirstCopyBackup: false,
        skipRoomsJsonBackup: true,
        afterSyncInTx: writeAux,
        now: this.now,
      });
      if (!auxWrittenInTx) {
        const needsInit = readMetaText(db.rawDb, META_ROOMS_STORE_INIT) !== '1';
        const needsSchema = readMetaText(db.rawDb, META_ROOM_SCHEMA_VERSION) !== String(ROOM_SCHEMA);
        const needsAuth = readMetaText(db.rawDb, META_ROOMS_SQLITE_AUTHORITATIVE) !== '1';
        if (needsInit || needsSchema || needsAuth || opts?.forceSync || this.lastAuxHash !== auxHash) {
          db.transaction((raw) => {
            writeAux(raw);
          });
        }
      }
      this.currentMarker = nextMarker;
      this.syncAuthoritySummary(nextMarker);
      this.lastAuxHash = auxHash;
      void summary;
      return;
    }

    // Fail-closed cutover / re-entry transition (BA-R2-1 + P-2):
    // 1. Capture pre-transition compatibility boundary and take verified pre-cutover snapshot of rooms.json first.
    const priorSchemaMarker = readLatticeSchemaMarker(this.dataDir) ?? null;
    const priorUserVersion = readSqliteUserVersion(db.rawDb);
    const hadPriorStoreInit = readMetaText(db.rawDb, META_ROOMS_STORE_INIT) === '1';

    const roomsJsonPath = path.join(this.dataDir, 'rooms', 'rooms.json');
    const roomsJsonExistedBefore = fs.existsSync(roomsJsonPath);
    const hadPreCutoverFile = roomsJsonExistedBefore && !isRoomsSqliteSentinelFile(roomsJsonPath);
    let cutoverSnapshot = opts?.cutoverSnapshot;
    if (!cutoverSnapshot && hadPreCutoverFile) {
      cutoverSnapshot = takeBoundedAtomicRoomsBackup(
        roomsJsonPath,
        'pre-sqlite-cutover',
        MAX_CUTOVER_SNAPSHOTS,
        existingMarker?.cutoverSnapshotPath,
        existingMarker?.cutoverSourceSha256,
      );
    }

    // When importing legacy rooms.json, verify full delivery-inclusive parity BEFORE writing transition records,
    // marking sqlite-only features, or replacing rooms.json with the sentinel.
    if (deferAuthorityCommit) {
      let importAuxWritten = false;
      const writeImportAux = (raw: DatabaseSync) => {
        writeMetaText(raw, META_ROOMS_STORE_AUX, auxJson);
        importAuxWritten = true;
      };
      const importSummary = importLegacyRoomsState(db, state, {
        sourcePath: 'rooms/sqlite',
        incremental: false,
        force: true,
        takeFirstCopyBackup: false,
        skipRoomsJsonBackup: true,
        afterSyncInTx: writeImportAux,
        now: this.now,
      });
      if (!importAuxWritten) {
        db.transaction((raw) => {
          writeImportAux(raw);
        });
      }
      const parity = verifyFullRoomsParity(state, db);
      if (!parity.equivalent) {
        throw coded(
          `Shared rooms import into SQLite failed parity verification (${summarizeParityFailure(parity)}). Legacy rooms.json was left untouched; rooms are read-only.`,
          'IMPORT_VERIFICATION_FAILED',
        );
      }
      void importSummary;
    }

    const snapshotPath = cutoverSnapshot?.path ?? existingMarker?.cutoverSnapshotPath;
    const snapshotSha = cutoverSnapshot?.sha256 ?? existingMarker?.cutoverSourceSha256;
    const cutoverId = randomUUID();

    const draftMarker: RoomsSqliteAuthorityMarker = {
      version: 1,
      authoritative: true,
      cutoverId,
      tookAuthorityAt: nowIso,
      updatedAt: nowIso,
      ...(snapshotPath ? { cutoverSnapshotPath: snapshotPath } : {}),
      ...(snapshotSha ? { cutoverSourceSha256: snapshotSha } : {}),
      lastSqliteCommitAt: nowIso,
      ...(existingMarker?.exportedToJsonAt ? { exportedToJsonAt: existingMarker.exportedToJsonAt } : {}),
    };
    const expectedSentinel = buildRoomsSqliteSentinel(draftMarker);

    const transitionBase = {
      version: 1 as const,
      cutoverId,
      startedAt: nowIso,
      ...(snapshotPath ? { cutoverSnapshotPath: snapshotPath } : {}),
      hadPreCutoverFile,
      ...(snapshotSha ? { preCutoverSha256: snapshotSha } : {}),
      sentinelSha256: expectedSentinel.sha256,
      priorSchemaMarker,
      priorUserVersion,
      hadPriorStoreInit,
    };

    // 2. Write durable transition record BEFORE fencing rooms.json or committing SQLite authority.
    writeCutoverTransition(this.dataDir, {
      ...transitionBase,
      state: 'fencing',
    });

    // 3. Ordering invariant (B1.2): mark SQLite-only rooms feature BEFORE committing authoritative SQLite room writes.
    if (!this.markedSqliteOnlyDbs.has(db)) {
      db.markSqliteOnlyFeature('rooms_sqlite');
      this.markedSqliteOnlyDbs.add(db);
    }

    let simulatedCrash = false;
    let currentState: RoomsCutoverTransitionRecord['state'] = 'fencing';
    try {
      // 4. Write AND verify the rooms.json older-build sentinel BEFORE committing META_ROOMS_SQLITE_AUTHORITATIVE='1'.
      this.onBeforeSentinelWrite?.(roomsJsonPath);
      opts?.onBeforeSentinelWrite?.(roomsJsonPath);
      const writtenSentinel = writeRoomsSqliteSentinel(this.dataDir, draftMarker);

      currentState = 'fenced';
      writeCutoverTransition(this.dataDir, {
        ...transitionBase,
        state: 'fenced',
        sentinelSha256: writtenSentinel.sha256,
        updatedAt: this.now().toISOString(),
      });

      if (this.onAfterSentinelBeforeDbCommit || opts?.onAfterSentinelBeforeDbCommit) {
        try {
          this.onAfterSentinelBeforeDbCommit?.(roomsJsonPath);
          opts?.onAfterSentinelBeforeDbCommit?.(roomsJsonPath);
        } catch (hookError) {
          simulatedCrash = true;
          throw hookError;
        }
      }

      const nextMarker: RoomsSqliteAuthorityMarker = {
        ...draftMarker,
        sentinelSha256: writtenSentinel.sha256,
      };

      // 5. Commit SQLite authority + room state (with cutoverId & sentinelSha256), record committed transition,
      //    write durable sqlite-authority.json, and remove the transition record.
      if (deferAuthorityCommit) {
        db.transaction((raw) => {
          writeMetaText(raw, META_ROOMS_STORE_INIT, '1');
          writeMetaText(raw, META_ROOM_SCHEMA_VERSION, String(ROOM_SCHEMA));
          writeMetaText(raw, META_ROOMS_SQLITE_AUTHORITATIVE, '1');
          writeMetaText(raw, META_ROOMS_SQLITE_AUTHORITY_JSON, JSON.stringify(nextMarker));
        });
      } else {
        let auxWrittenInTx = false;
        const writeAux = (raw: DatabaseSync) => {
          writeMetaText(raw, META_ROOMS_STORE_INIT, '1');
          writeMetaText(raw, META_ROOM_SCHEMA_VERSION, String(ROOM_SCHEMA));
          writeMetaText(raw, META_ROOMS_SQLITE_AUTHORITATIVE, '1');
          writeMetaText(raw, META_ROOMS_SQLITE_AUTHORITY_JSON, JSON.stringify(nextMarker));
          writeMetaText(raw, META_ROOMS_STORE_AUX, auxJson);
          auxWrittenInTx = true;
        };
        const summary = importLegacyRoomsState(db, state, {
          sourcePath: 'rooms/sqlite',
          incremental: !opts?.forceSync,
          force: Boolean(opts?.forceSync),
          takeFirstCopyBackup: false,
          skipRoomsJsonBackup: true,
          afterSyncInTx: writeAux,
          now: this.now,
        });
        if (!auxWrittenInTx) {
          db.transaction((raw) => {
            writeAux(raw);
          });
        }
        void summary;
      }

      currentState = 'committed';
      writeCutoverTransition(this.dataDir, {
        ...transitionBase,
        state: 'committed',
        sentinelSha256: writtenSentinel.sha256,
        updatedAt: this.now().toISOString(),
      });

      if (this.onAfterDbCommitBeforeJournalRemove || opts?.onAfterDbCommitBeforeJournalRemove) {
        try {
          this.onAfterDbCommitBeforeJournalRemove?.(roomsJsonPath);
          opts?.onAfterDbCommitBeforeJournalRemove?.(roomsJsonPath);
        } catch (hookError) {
          simulatedCrash = true;
          throw hookError;
        }
      }

      writeAuthorityMarkerFile(this.dataDir, nextMarker);
      removeCutoverTransition(this.dataDir);
      this.currentMarker = nextMarker;
      this.syncAuthoritySummary(nextMarker);
      this.lastAuxHash = auxHash;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const errCode = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
      if (simulatedCrash || errCode === 'SIMULATED_CRASH') {
        throw coded(
          `SQLite rooms cutover interrupted at state=${currentState} (${detail}); transition journal retained for recovery.`,
          'CUTOVER_FENCE_FAILED',
        );
      }

      let sqliteAlreadyCommitted = false;
      try {
        sqliteAlreadyCommitted = readMetaText(db.rawDb, META_ROOMS_SQLITE_AUTHORITATIVE) === '1';
      } catch {
        sqliteAlreadyCommitted = false;
      }

      if (!sqliteAlreadyCommitted) {
        let restoredCleanly = false;
        try {
          if (hadPreCutoverFile && cutoverSnapshot && fs.existsSync(cutoverSnapshot.path)) {
            const snapBytes = fs.readFileSync(cutoverSnapshot.path);
            const needsRestore = !fs.existsSync(roomsJsonPath) || sha256Buffer(fs.readFileSync(roomsJsonPath)) !== cutoverSnapshot.sha256;
            if (needsRestore) {
              writeFileDurable(roomsJsonPath, snapBytes);
            }
            restoredCleanly = fs.existsSync(roomsJsonPath) && sha256Buffer(fs.readFileSync(roomsJsonPath)) === cutoverSnapshot.sha256;
          } else if (!hadPreCutoverFile) {
            if (fs.existsSync(roomsJsonPath)) {
              fs.rmSync(roomsJsonPath, { force: true });
            }
            restoredCleanly = !fs.existsSync(roomsJsonPath);
          }
        } catch {
          restoredCleanly = false;
        }

        if (restoredCleanly) {
          try {
            if (!hadPriorStoreInit) {
              db.transaction((raw) => {
                raw.prepare('DELETE FROM metadata WHERE key = ?').run(META_ROOMS_STORE_INIT);
              });
            }
            restoreRoomsSchemaCompatibilityBoundary(db, priorSchemaMarker, priorUserVersion);
            this.markedSqliteOnlyDbs.delete(db);
          } catch {
            // Keep transition record if compatibility restoration failed so recovery can inspect it.
            restoredCleanly = false;
          }
        }

        if (restoredCleanly) {
          removeCutoverTransition(this.dataDir);
        } else {
          try {
            writeCutoverTransition(this.dataDir, {
              ...transitionBase,
              state: currentState === 'committed' ? 'fenced' : currentState,
              updatedAt: this.now().toISOString(),
              error: detail,
            });
          } catch {
            // Best-effort transition failure marker.
          }
        }
      } else {
        // SQLite authority already committed: never remove the sentinel; leave committed transition record so startup recovery completes it.
        try {
          writeCutoverTransition(this.dataDir, {
            ...transitionBase,
            state: 'committed',
            updatedAt: this.now().toISOString(),
            error: detail,
          });
        } catch {
          // Best-effort transition failure marker.
        }
      }

      throw coded(
        `SQLite rooms cutover failed while fencing rooms.json (${detail}); SQLite authority was not committed and rooms are read-only.`,
        'CUTOVER_FENCE_FAILED',
      );
    }
  }
}

export interface ExportSqliteRoomsOptions {
  readonly db?: LatticeDb;
  readonly now?: () => Date;
  readonly requireRefusedRollback?: boolean;
  readonly authoritativeStore?: RoomsAuthoritySummary['authoritativeStore'];
  readonly onAfterTargetWrite?: (roomsJsonPath: string) => void;
}

export interface ExportSqliteRoomsResult {
  readonly exportedAt: string;
  readonly roomsJsonPath: string;
  readonly sha256: string;
  readonly backupPath?: string;
  readonly roomsCount: number;
  readonly messagesCount: number;
  readonly deliveriesCount: number;
  readonly teamsCount: number;
  readonly tasksCount: number;
  readonly verifiedEquivalent: true;
}

/**
 * Explicit verified reverse migration from authoritative SQLite rooms back to `rooms/rooms.json`.
 * - Refuses (`CONFLICT`) whenever legacy `rooms.json` is authoritative (including default-off shadow copies with rows
 *   and post-export folders). When `requireRefusedRollback` is set (in-app route), restricts export strictly to
 *   guarded `refused-rollback` mode where no active SQLite rooms writer is running.
 * - Offline calls without a passed `db` acquire the exclusive SQLite writer lock via `LatticeDb.open(dataDir)` so
 *   any live SQLite writer is refused cleanly with `WRITER_LOCKED`.
 * - Verifies full delivery-inclusive parity (`verifyFullRoomsParity`) BEFORE touching `rooms/rooms.json` so parity
 *   failures never clobber the `schemaVersion: 3` sentinel or legacy file.
 * - Exports SQLite room + team + task + delivery + action + activity state atomically to `rooms/rooms.json`
 *   (with a bounded atomic backup of any prior `rooms.json`) and re-verifies SHA-256 + full parity on disk.
 * - Updates BOTH SQLite `metadata` and `data/rooms/sqlite-authority.json` with `authoritative: false`,
 *   `exportedToJsonAt`, and `exportedJsonSha256` so switching `LATTICE_NATIVE_ROOMS_SQLITE` OFF succeeds cleanly.
 */
export function exportSqliteRoomsToJson(
  dataDir: string,
  options: ExportSqliteRoomsOptions = {},
): ExportSqliteRoomsResult {
  const now = options.now ?? (() => new Date());
  if (options.authoritativeStore === 'sqlite') {
    throw coded(
      'Shared rooms are actively running with SQLite authority enabled. Restart with SQLite rooms disabled (--no-rooms-sqlite / LATTICE_NATIVE_ROOMS_SQLITE=off) to enter guarded rollback mode, or stop the service and run the offline export CLI.',
      'CONFLICT',
    );
  }
  if (options.requireRefusedRollback && options.authoritativeStore && options.authoritativeStore !== 'refused-rollback') {
    throw coded(
      'Shared rooms are currently authoritative in rooms.json; refusing SQLite export so legacy rooms, teams, tasks, deliveries, actions, and activity are not overwritten.',
      'CONFLICT',
    );
  }
  const sharedDb = options.db;
  const dbPath = path.join(dataDir, LATTICE_STORE, 'lattice.sqlite');
  if (!sharedDb && !fs.existsSync(dbPath)) {
    throw coded('No SQLite rooms database exists in this data folder; rooms are already authoritative in rooms.json.', 'CONFLICT');
  }
  const ownedDb = sharedDb ? undefined : LatticeDb.open(dataDir);
  const db = sharedDb ?? ownedDb!;

  try {
    if (db.schemaTooNew) {
      throw coded(NEWER_ROOMS_MSG, 'UNAVAILABLE');
    }
    const schemaProblem = checkSqliteRoomSchemaVersion(db.rawDb);
    if (schemaProblem) {
      throw coded(schemaProblem, 'UNAVAILABLE');
    }
    if (db.readOnly) {
      throw coded('Cannot record reverse rooms export while SQLite database is read-only.', 'UNAVAILABLE');
    }

    const transitionRead = readCutoverTransition(dataDir);
    if (transitionRead.status !== 'missing') {
      const recovery = recoverInterruptedRoomsCutover(dataDir, db);
      if (recovery.outcome === 'refused') {
        throw coded(recovery.reason, 'CONFLICT');
      }
    }

    const initialized = readMetaText(db.rawDb, META_ROOMS_STORE_INIT) === '1';
    const dbAuthoritative = readMetaText(db.rawDb, META_ROOMS_SQLITE_AUTHORITATIVE) === '1';
    const dbAuthJsonRaw = readMetaText(db.rawDb, META_ROOMS_SQLITE_AUTHORITY_JSON);
    const dbMarker = readDbAuthorityMarker(db.rawDb);
    if (dbAuthJsonRaw !== undefined && !dbMarker) {
      throw coded(
        'SQLite rooms authority metadata (rooms_sqlite:authority) is invalid; refusing export leaving rooms.json untouched.',
        'CONFLICT',
      );
    }
    const fileRead = readAuthorityMarkerFile(dataDir);
    const fileMarker = fileRead.status === 'ok' ? fileRead.marker : undefined;
    const roomsDir = path.join(dataDir, 'rooms');
    const roomsJsonPath = path.join(roomsDir, 'rooms.json');
    const sentinelInfo = readRoomsSqliteSentinel(roomsJsonPath);
    const legacyIsSentinel = sentinelInfo !== undefined;

    const sqliteIsAuthoritative = dbAuthoritative || dbMarker?.authoritative === true;
    const refusedRollback =
      fileMarker?.authoritative === true
      || legacyIsSentinel
      || (fileRead.status === 'corrupt' && (initialized || sqliteIsAuthoritative));

    if (!sqliteIsAuthoritative && !refusedRollback) {
      throw coded(
        'SQLite is not the authoritative rooms store for this data folder (rooms.json is authoritative); refusing export so legacy rooms, teams, tasks, deliveries, actions, and activity are not overwritten.',
        'CONFLICT',
      );
    }
    if (options.requireRefusedRollback && !refusedRollback) {
      throw coded(
        'In-app SQLite rooms export is restricted to guarded rollback mode (refused-rollback); refusing export so rooms.json is not overwritten.',
        'CONFLICT',
      );
    }
    if (!initialized && !sqliteIsAuthoritative) {
      throw coded(
        'SQLite rooms storage has not been initialized in this data folder; refusing export so rooms.json is not overwritten with incomplete state.',
        'CONFLICT',
      );
    }

    // Section 42 + O-5: Verify immutable DB/file cutover identity agreement AND verify rooms.json (if present)
    // is still the exact recorded cutover sentinel so replaced DBs or external writes never silently overwrite rooms.json.
    if (fileRead.status === 'ok' && !doRoomsCutoverMarkersMatch(dbMarker, fileMarker)) {
      throw coded(
        'SQLite rooms authority markers (lattice.sqlite vs rooms/sqlite-authority.json) disagree on cutover identity, timestamp, or sentinel SHA-256; refusing export leaving rooms.json untouched.',
        'CONFLICT',
      );
    }
    if (!dbMarker || dbMarker.authoritative !== true) {
      throw coded(
        'SQLite rooms authority marker in lattice.sqlite is missing or non-authoritative; refusing export leaving rooms.json untouched.',
        'CONFLICT',
      );
    }
    const existingMarker = dbMarker ?? fileMarker;
    const expectedSentinelSha = dbMarker.sentinelSha256 ?? fileMarker?.sentinelSha256;
    if (fs.existsSync(roomsJsonPath)) {
      if (!legacyIsSentinel) {
        throw coded(
          'rooms/rooms.json is no longer a valid SQLite cutover sentinel (it appears to have been modified or replaced externally); refusing export leaving rooms.json untouched.',
          'CONFLICT',
        );
      }
      if (expectedSentinelSha) {
        const currentRoomsSha = sha256Buffer(fs.readFileSync(roomsJsonPath));
        if (currentRoomsSha !== expectedSentinelSha) {
          throw coded(
            'rooms/rooms.json SHA-256 does not match the recorded SQLite cutover sentinel; refusing export leaving rooms.json untouched.',
            'CONFLICT',
          );
        }
      }
      if (dbMarker.cutoverId && sentinelInfo.cutoverId && sentinelInfo.cutoverId !== dbMarker.cutoverId) {
        throw coded(
          'rooms/rooms.json sentinel cutoverId disagrees with lattice.sqlite authority cutoverId; refusing export leaving rooms.json untouched.',
          'CONFLICT',
        );
      }
    }

    const { state } = loadFullRoomStateFromSqlite(db);
    const serialized = JSON.stringify(state);
    const expectedSha256 = sha256Buffer(serialized);

    // Pre-write parity verification: refuse BEFORE touching rooms.json or writing backups if SQLite state fails parity.
    const preWriteParity = verifyFullRoomsParity(JSON.parse(serialized) as RoomState, db);
    if (!preWriteParity.equivalent) {
      throw coded(
        `SQLite rooms failed full parity verification before export (${summarizeParityFailure(preWriteParity)}); rooms.json untouched and SQLite authority retained.`,
        'EXPORT_VERIFICATION_FAILED',
      );
    }

    // O-6 / O-9: Stage exported JSON to sibling temp file and verify SHA-256 + full parity BEFORE replacing rooms.json.
    fs.mkdirSync(roomsDir, { recursive: true });
    const stagePath = path.join(roomsDir, 'rooms.json.export-verify.tmp');
    let backup: { readonly path: string; readonly sha256: string } | undefined;
    let actualSha256: string;
    try {
      writeDurable(stagePath, serialized);
      const stagedBytes = fs.readFileSync(stagePath);
      const stagedSha256 = sha256Buffer(stagedBytes);
      if (stagedSha256 !== expectedSha256) {
        throw coded(
          'Staged rooms.json export failed SHA-256 verification before replacement; rooms.json untouched and SQLite authority retained.',
          'EXPORT_VERIFICATION_FAILED',
        );
      }
      const stagedParsed = JSON.parse(stagedBytes.toString('utf8')) as RoomState;
      const stagedParity = verifyFullRoomsParity(stagedParsed, db);
      if (!stagedParity.equivalent) {
        throw coded(
          `Staged rooms.json export failed full parity verification before replacement (${summarizeParityFailure(stagedParity)}); rooms.json untouched and SQLite authority retained.`,
          'EXPORT_VERIFICATION_FAILED',
        );
      }

      const preExportExisted = fs.existsSync(roomsJsonPath);
      backup = takeBoundedAtomicRoomsBackup(roomsJsonPath, 'pre-export', MAX_EXPORT_BACKUPS);
      renameWithRetry(stagePath, roomsJsonPath);

      const restorePreExportTarget = (): { readonly restored: boolean; readonly restoreError?: string } => {
        try {
          if (backup && fs.existsSync(backup.path)) {
            const backupBytes = fs.readFileSync(backup.path);
            if (sha256Buffer(backupBytes) !== backup.sha256) {
              return {
                restored: false,
                restoreError: `Pre-export backup failed SHA-256 verification before restore (${backup.path}).`,
              };
            }
            writeFileDurable(roomsJsonPath, backupBytes);
            const restoredBytes = fs.readFileSync(roomsJsonPath);
            if (sha256Buffer(restoredBytes) !== backup.sha256) {
              return {
                restored: false,
                restoreError: 'Restored rooms.json failed SHA-256 verification against the pre-export backup.',
              };
            }
            return { restored: true };
          }
          if (!preExportExisted) {
            fs.rmSync(roomsJsonPath, { force: true });
            if (fs.existsSync(roomsJsonPath)) {
              return {
                restored: false,
                restoreError: 'Unable to remove newly written rooms.json during rollback restore.',
              };
            }
            return { restored: true };
          }
          return {
            restored: false,
            restoreError: backup
              ? `Pre-export backup file is missing (${backup.path}).`
              : 'No pre-export backup file was available to restore rooms.json.',
          };
        } catch (restoreErr) {
          return {
            restored: false,
            restoreError: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
          };
        }
      };

      try {
        options.onAfterTargetWrite?.(roomsJsonPath);
        // Round-trip verification on disk: SHA-256 + full delivery-inclusive parity (rooms, rosters, messages, deliveries, tasks, teams, aux).
        const diskBytes = fs.readFileSync(roomsJsonPath);
        actualSha256 = sha256Buffer(diskBytes);
        if (actualSha256 !== expectedSha256) {
          throw coded('Exported rooms.json failed SHA-256 verification on disk', 'EXPORT_VERIFICATION_FAILED');
        }

        const parsed = JSON.parse(diskBytes.toString('utf8')) as RoomState;
        const parity = verifyFullRoomsParity(parsed, db);
        if (!parity.equivalent) {
          throw coded(
            `Exported rooms.json failed full parity verification against SQLite (${summarizeParityFailure(parity)})`,
            'EXPORT_VERIFICATION_FAILED',
          );
        }
      } catch (verifyError) {
        const restoreResult = restorePreExportTarget();
        const code = verifyError && typeof verifyError === 'object' && 'code' in verifyError
          ? (verifyError as { code?: unknown }).code
          : undefined;
        const rawDetail = verifyError instanceof Error ? verifyError.message : String(verifyError);
        const verifyDetail = code === 'EXPORT_VERIFICATION_FAILED'
          ? rawDetail
          : `Exported rooms.json failed post-write verification (${rawDetail})`;
        if (!restoreResult.restored) {
          const backupLabel = backup?.path ?? '(unavailable)';
          const restoreErrDetail = restoreResult.restoreError ?? 'unknown restore error';
          throw coded(
            `UNRESOLVED RECOVERY REQUIRED: ${verifyDetail}. Automatic restore of ${roomsJsonPath} from backup (${backupLabel}) FAILED (${restoreErrDetail}). SQLite authority is retained; recover manually from backup or re-run verified export.`,
            'EXPORT_VERIFICATION_FAILED',
          );
        }
        throw coded(
          `${verifyDetail}; pre-export sentinel restored and SQLite authority retained.`,
          'EXPORT_VERIFICATION_FAILED',
        );
      }
    } finally {
      try {
        fs.rmSync(stagePath, { force: true });
      } catch {
        // Ignore temp cleanup errors.
      }
    }

    const exportedAt = now().toISOString();
    const nextMarker: RoomsSqliteAuthorityMarker = {
      version: 1,
      authoritative: false,
      ...(existingMarker?.cutoverId ? { cutoverId: existingMarker.cutoverId } : {}),
      tookAuthorityAt: existingMarker?.tookAuthorityAt ?? exportedAt,
      updatedAt: exportedAt,
      ...(existingMarker?.cutoverSnapshotPath ? { cutoverSnapshotPath: existingMarker.cutoverSnapshotPath } : {}),
      ...(existingMarker?.cutoverSourceSha256 ? { cutoverSourceSha256: existingMarker.cutoverSourceSha256 } : {}),
      ...(existingMarker?.lastSqliteCommitAt ? { lastSqliteCommitAt: existingMarker.lastSqliteCommitAt } : {}),
      exportedToJsonAt: exportedAt,
      exportedJsonSha256: actualSha256,
    };

    db.transaction((raw) => {
      writeMetaText(raw, META_ROOMS_SQLITE_AUTHORITATIVE, '0');
      writeMetaText(raw, META_ROOMS_SQLITE_AUTHORITY_JSON, JSON.stringify(nextMarker));
    });
    writeAuthorityMarkerFile(dataDir, nextMarker);

    return {
      exportedAt,
      roomsJsonPath,
      sha256: actualSha256,
      ...(backup ? { backupPath: backup.path } : {}),
      roomsCount: state.rooms.length,
      messagesCount: state.messages.length,
      deliveriesCount: state.deliveries.length,
      teamsCount: state.teams.length,
      tasksCount: state.tasks.length,
      verifiedEquivalent: true,
    };
  } finally {
    if (ownedDb) {
      try {
        ownedDb.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

export function createRoomStorage(options: {
  readonly dataDir: string;
  readonly backend?: RoomStorageBackend;
  readonly sqliteDb?: LatticeDb | (() => LatticeDb | undefined);
}): RoomStorage {
  const backend: RoomStorageBackend = options.backend ?? (isRoomsSqliteEnabled() ? 'sqlite' : 'json');
  if (backend === 'sqlite') {
    return new SqliteRoomStorage({ dataDir: options.dataDir, db: options.sqliteDb });
  }
  return new JsonRoomStorage(options.dataDir);
}
