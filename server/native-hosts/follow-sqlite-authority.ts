import fs from 'node:fs';
import path from 'node:path';
import { writeFileDurable } from '../lib/durable-write.js';
import { probeAgentsSqliteAuthoritativeReadOnly } from '../agents/managed/sqlite-store.js';
import { ORIGIN_FILE, readOrigin } from '../config/origin.js';
import { checkAgentsCutoverCompatibility, LATTICE_SCHEMA_VERSION, readAgentsCutoverTransition, readLatticeSchemaMarker } from '../db/data-schema.js';
import { roomsEmptyCutoverInterrupted, roomsSqliteCommitPending, roomsSqliteMarkerAuthoritative } from '../orchestration/rooms-storage.js';
import { NATIVE_AGENTS_SQLITE_SWITCH, NATIVE_ROOMS_SQLITE_SWITCH, type NativeHostFlags } from './flags.js';

/**
 * Called for an owned release folder before ensureInstance or any store is opened. loadConfig may already have
 * created the two configuration files. Treat any other entry as existing data, including partial migrations,
 * backups or a store from a newer build. An unset switch on those folders still follows the individual markers.
 */
export function firstStartStorageFlags(
  dataDir: string, env: NodeJS.ProcessEnv, overrides: Partial<NativeHostFlags>,
): Partial<NativeHostFlags> | undefined {
  if (readOrigin(dataDir)?.legacy !== false) return undefined;
  const initial = fs.readdirSync(dataDir, { withFileTypes: true }).every(entry =>
    entry.isFile() && (entry.name === ORIGIN_FILE || entry.name === 'config.json' || (process.platform !== 'win32' && entry.name === '.service.lock')));
  if (!initial) return undefined;
  return {
    ...overrides,
    ...(!env[NATIVE_AGENTS_SQLITE_SWITCH]?.trim() && overrides.agentsSqlite === undefined ? { agentsSqlite: true } : {}),
    ...(!env[NATIVE_ROOMS_SQLITE_SWITCH]?.trim() && overrides.roomsSqlite === undefined ? { roomsSqlite: true } : {}),
  };
}

/**
 * Record the fresh folder decision under the startup lock, before ensureInstance or either store can leave files.
 * This is a request to initialize an empty store only. A pre-existing file, a cutover marker or a journal always
 * goes through the normal authority checks. A successful startup retires the request, including explicit opt-outs.
 */
export function beginReleaseStorage(dataDir: string, env: NodeJS.ProcessEnv, overrides: Partial<NativeHostFlags>) {
  const origin = readOrigin(dataDir);
  if (origin?.legacy !== false || !origin.recordedAt) return;
  const file = path.join(dataDir, 'sqlite-setup.pending.json');
  const initial = firstStartStorageFlags(dataDir, env, overrides);
  let text: string, flags: Partial<NativeHostFlags>;
  if (initial) {
    flags = initial;
    text = JSON.stringify({ version: 1, origin: origin.recordedAt, agents: !!initial.agentsSqlite, rooms: !!initial.roomsSqlite });
    writeFileDurable(file, text);
  } else {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isFile() || st.size > 1024) throw new Error('The pending storage setup record is invalid. No store was opened.');
    text = fs.readFileSync(file, 'utf8');
    let record;
    try { record = JSON.parse(text); }
    catch { throw new Error('The pending storage setup record is invalid. No store was opened.'); }
    if (record?.version !== 1 || record.origin !== origin.recordedAt || typeof record.agents !== 'boolean' || typeof record.rooms !== 'boolean') {
      throw new Error('The pending storage setup record does not match this data folder. No store was opened.');
    }
    const absent = (...names: string[]) => names.every(name => !fs.lstatSync(path.join(dataDir, name), { throwIfNoEntry: false }));
    const retryEmptyAgents = () => {
      const journal = readAgentsCutoverTransition(dataDir).record;
      return journal?.hadPreCutoverFile === false && (journal.state === 'fencing' || journal.state === 'fenced');
    };
    flags = {
      ...overrides,
      ...(record.agents && overrides.agentsSqlite === undefined && !env[NATIVE_AGENTS_SQLITE_SWITCH]?.trim()
        && absent('lattice/agents-sqlite-authority.json')
        && (absent('orchestration/state.json', 'lattice/agents-cutover-transition.json') || retryEmptyAgents()) ? { agentsSqlite: true } : {}),
      ...(record.rooms && overrides.roomsSqlite === undefined && !env[NATIVE_ROOMS_SQLITE_SWITCH]?.trim()
        && absent('rooms/sqlite-authority.json')
        && (absent('rooms/rooms.json', 'lattice/rooms-cutover-transition.json') || roomsEmptyCutoverInterrupted(dataDir)) ? { roomsSqlite: true } : {}),
    };
  }
  return { flags, complete() {
    if (fs.readFileSync(file, 'utf8') === text) fs.unlinkSync(file);
  } };
}

/**
 * A data folder already cut over to SQLite keeps what it moved there: its agents and sessions (Agents SQLite authority)
 * and its Teams and shared conversations (Rooms SQLite authority). A run that left a switch unset follows that folder's
 * authority instead of opening it read-only (2026-12-10).
 *
 * Found on the owner’s v2: its folder was cut over (Rooms on 2026-12-09, Agents on 2026-12-10) by runs with the switches on;
 * later runs, with the switches unset (their default is off), fenced the operations store read-only ("…requires reader
 * version 6; this build reads 7…"), and that one reason came back as every runtime's availability, so New agent offered
 * none. Following Agents alone would have left Teams and shared conversations read-only (Aura's review).
 *
 * Nothing is cut over here. A matching journal and committed DB marker can also select the existing recovery path
 * before the external marker is published. The store verifies its full fence before it admits writes. In all cases this
 * build can read the data (Agents: the operations store's own compatibility check with the switch on; Rooms: a valid
 * `rooms/sqlite-authority.json` and a `lattice/schema.json` whose minReader this build meets). An explicit choice wins:
 * the switch set either way, or a caller's explicit flag, is left as given, so an explicit off keeps the read-only
 * rollback fence. A data version this build cannot read is never followed, so that store stays fenced as before.
 */
export function followCutOverSqliteAuthority(
  flags: NativeHostFlags,
  dataDir: string,
  env: NodeJS.ProcessEnv,
  explicit: { readonly agentsSqlite: boolean; readonly roomsSqlite: boolean },
): { flags: NativeHostFlags; followed: { agents: boolean; rooms: boolean } } {
  const chosen = (key: string) => (env[key] ?? '').trim() !== '';
  const agents = !flags.agentsSqlite && !explicit.agentsSqlite && !chosen(NATIVE_AGENTS_SQLITE_SWITCH) && agentsCutOverReadable(dataDir);
  const rooms = !flags.roomsSqlite && !explicit.roomsSqlite && !chosen(NATIVE_ROOMS_SQLITE_SWITCH) && roomsCutOverReadable(dataDir);
  return {
    flags: agents || rooms ? { ...flags, ...(agents ? { agentsSqlite: true } : {}), ...(rooms ? { roomsSqlite: true } : {}) } : flags,
    followed: { agents, rooms },
  };
}

function agentsCutOverReadable(dataDir: string): boolean {
  try {
    const compat = checkAgentsCutoverCompatibility(dataDir, { agentsSqliteEnabled: true });
    if (compat.refused) return false;
    if (compat.marker) return compat.marker.authoritative === true;
    const transition = readAgentsCutoverTransition(dataDir).record;
    if (!transition?.cutoverId) return false;
    const db = probeAgentsSqliteAuthoritativeReadOnly(dataDir);
    return db.authoritative && db.marker?.authoritative === true && db.marker.cutoverId === transition.cutoverId;
  } catch {
    return false;
  }
}

function roomsCutOverReadable(dataDir: string): boolean {
  try {
    if (!roomsSqliteMarkerAuthoritative(dataDir) && !roomsSqliteCommitPending(dataDir)) return false;
    const schema = readLatticeSchemaMarker(dataDir);
    return !!schema && schema.minReader <= LATTICE_SCHEMA_VERSION;
  } catch {
    return false;
  }
}
