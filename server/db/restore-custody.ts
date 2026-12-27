import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { CustodyRecord, ManagedState } from '../../shared/unified.js';
import { custodyPairing, readCustodyRecords, RuntimeCustody } from '../agents/managed/custody.js';
import { loadOrchestrationStateFromSqlite, META_AGENTS_ORCH_STATE_JSON, parseAuthoritativeOrchestrationStateStrict } from '../agents/managed/sqlite-store.js';
import type { LatticeDb } from './lattice-db.js';
import { decodeEventFrame, EVENT_FRAME_BYTES, EVENT_RETAIN_COUNT } from '../orchestration/event-frames.js';
import { backupPaths, fileDigest, requireLocal } from './lattice-backups.js';

export interface RestoreReview {
  held: string[];
  uncertain: number;
  canUndo: boolean;
}

export interface CustodySwap { original?: string; incoming: string }

export const custodyPath = (root: string) => path.join(root, 'orchestration', 'custody.json');
const settled = (r: CustodyRecord) => r.state === 'released' || r.state === 'attested';

// A session can exist on both sides of a restore with completely different turns. Never let the
// latest record supply an outcome or native id for a turn the selected database doesn't contain.
function pairs(state: ManagedState, record: CustodyRecord): boolean {
  const s = state.sessions.find(s => s.id === record.sessionId);
  if (!s || record.origin || record.warm) return false;
  const a = state.actions.find(a => a.kind === 'send' && a.id === record.actionId && a.sessionId === s.id);
  if (!a || (a.generation && record.generation !== a.generation)) return false;
  const kind = custodyPairing(s, state.actions, record);
  return kind === 'reservation-ahead' || (kind === 'matched' && (a.generation ?? s.binding.generation) === record.generation);
}

function reconcile(state: ManagedState, current: CustodyRecord[], previous: CustodyRecord[]): CustodyRecord[] {
  const result: CustodyRecord[] = [];
  for (const record of current) {
    if (record.origin === 'legacy') { result.push(record); continue; }
    const original = record.origin === 'recovery'
      ? { ...record, sessionId: record.recoverySessionId!, recoverySessionId: undefined, origin: undefined }
      : record;
    if (pairs(state, original) && !result.some(r => r.sessionId === original.sessionId)) {
      result.push(original);
    } else if (!settled(record)) {
      // Preserve exact action, generation, process identity and access. The standalone recovery
      // controls can inspect and attest this hold without touching a different managed session.
      result.push(record.origin === 'recovery' ? record : {
        ...record, origin: 'recovery', recoverySessionId: record.sessionId, sessionId: 'recovery_' + randomUUID(),
        warm: undefined, state: 'cleanup-pending',
      });
    }
  }
  // Undo can supply exact, settled evidence which was archived with the displaced database.
  // Never resurrect a previously live process or override a newer unresolved record.
  for (const record of previous) {
    if (settled(record) && pairs(state, record) && !result.some(r => r.sessionId === record.sessionId || r.actionId === record.actionId)) result.push(record);
  }
  return result;
}

// A later reservation moves the last released generation from custody.json into its action.
// Only reuse proof for the exact session incarnation, turn and generation. The stage still
// validates the records with the ordinary journal reader before any live files move.
function earlierExits(dataDir: string, target: ManagedState, check: (db: DatabaseSync) => void): CustodyRecord[] {
  const { db } = backupPaths(dataDir);
  if (!requireLocal(db) || !target.sessions.some(s => s.activeAction || s.binding.generation)) return [];
  try {
    const source = new DatabaseSync(db, { readOnly: true });
    try {
      check(source);
      const raw = source.prepare('SELECT value FROM metadata WHERE key=?').get(META_AGENTS_ORCH_STATE_JSON)?.value;
      if (typeof raw !== 'string') return [];
      const live = parseAuthoritativeOrchestrationStateStrict(raw).managed;
      const sessions = new Map(live.sessions.map(s => [s.id, s]));
      const targets = new Map(target.sessions.map(s => [s.id, s]));
      return live.actions.flatMap(a => {
        const s = targets.get(a.sessionId), now = sessions.get(a.sessionId), r = a.custody;
        return s && now && s.createdAt === now.createdAt && s.cwd === now.cwd && s.provider === now.provider
          && a.kind === 'send' && a.generation && s.binding.generation === a.generation && r?.state === 'released'
          && r.actionId === a.id && r.sessionId === a.sessionId && r.generation === a.generation && r.submitted
          && r.turn && a.terminalResult?.state === r.turn.state ? [r] : [];
      });
    } finally { source.close(); }
  } catch { return []; } // A damaged current database cannot prove exit. Keep an unresolved turn held.
}

// Inspect the last complete, checksummed frame without repairing or writing to the
// live journal. One incomplete tail and one complete frame fit in this window.
function journalEnd(dataDir: string): number {
  let file = dataDir;
  for (const part of ['orchestration', 'managed-history']) {
    file = path.join(file, part);
    if (!requireLocal(file, true)) return 1;
  }
  file = path.join(file, 'events.jsonl');
  if (!requireLocal(file)) return 1;
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, 2 * EVENT_FRAME_BYTES + 1));
    if (fs.readSync(fd, buf, 0, buf.length, size - buf.length) !== buf.length) throw new Error('Could not read the end of conversation history.');
    const end = buf.lastIndexOf(10);
    if (buf.length - end - 1 >= EVENT_FRAME_BYTES) throw new Error('The end of conversation history is damaged.');
    if (end < 0) return 1;
    const start = buf.subarray(0, end).lastIndexOf(10) + 1;
    return decodeEventFrame(buf.subarray(start, end)).nextSeq;
  } finally { fs.closeSync(fd); }
}

// Freeze the boundary on the staged database. A later startup advances nextSeq,
// so comparing it at display time would lose the distinction after the first send.
// Undo starts from the chosen database's own ranges, never from the displaced one.
function markRetainedHistory(dataDir: string, db: DatabaseSync, state: ManagedState) {
  const end = journalEnd(dataDir);
  if (end <= state.nextSeq) return;
  const oldest = Math.max(1, end - EVENT_RETAIN_COUNT);
  const ranges = (state.retainedRanges ?? []).filter(([, stop]) => stop > oldest);
  const last = ranges.at(-1);
  if (last && last[1] >= state.nextSeq) last[1] = Math.max(last[1], end);
  else ranges.push([Math.max(state.nextSeq, oldest), end]);
  db.prepare("UPDATE metadata SET value = json_set(value, '$.managed.retainedRanges', json(?)) WHERE key = ?")
    .run(JSON.stringify(ranges), META_AGENTS_ORCH_STATE_JSON);
}

/** Run the ordinary custody reader on the private stage. It can import an uncertain turn when
 * no proof of exit exists. Startup's normal projected-custody rules alone release SQL holds. */
export function stageCustody(dataDir: string, work: string, db: LatticeDb, previous: CustodyRecord[], check: (db: DatabaseSync) => void) {
  const state = loadOrchestrationStateFromSqlite(db).managed;
  markRetainedHistory(dataDir, db.rawDb, state);
  const file = custodyPath(dataDir), incoming = custodyPath(work);
  const original = requireLocal(file) ? fileDigest(file) : undefined;
  const current = original ? readCustodyRecords(file) : [];
  const records = reconcile(state, current, [...previous, ...earlierExits(dataDir, state, check)]);
  fs.mkdirSync(path.dirname(incoming), { mode: 0o700 });
  fs.writeFileSync(incoming, JSON.stringify({ version: 1, records }), { flag: 'wx', mode: 0o600, flush: true });
  const journal = new RuntimeCustody(path.dirname(incoming), state);
  journal.assertAvailable();
  // Re-check the resulting size and record count after importing missing turns.
  readCustodyRecords(incoming);
  const held = [...new Set(journal.unresolved().filter(r => r.access !== 'read' && !(r.openCodeProbe && r.state === 'cleanup-pending')).map(r => r.cwd))];
  const uncertain = Number(db.rawDb.prepare("SELECT count(*) AS n FROM execution_sessions WHERE custody_state='uncertain'").get()!.n);
  return { swap: { original, incoming: fileDigest(incoming) }, held, uncertain };
}
