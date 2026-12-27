import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupPaths, fileDigest, requireLocal, sidecars } from './lattice-backups.js';
import { stagePreviousDatabase, type RecoveryCopy } from './recovery-copies.js';

const invalid = 'Cannot verify the message references in this database copy.';
const missing = 'A required message, attachment or context file is missing or damaged. Nothing was replaced. Choose a different copy or recover the matching managed-history folder.';

/** The projected orchestration document is authoritative. Normalized session rows
 * omit the immutable payloads, including evidence from turns still in progress. */
export function databasePayloads(db: DatabaseSync): Set<string> {
  const get = db.prepare('SELECT value FROM metadata WHERE key = ?');
  const row = get.get('agents_store:orchestration_state');
  const refs = new Set<string>();
  if (!row) {
    if (get.get('agents_store:initialized')?.value === '1' || get.get('agents_sqlite_authoritative')?.value === '1') throw new Error(invalid);
    return refs; // Before agent-store initialization.
  }
  if (typeof row.value !== 'string') throw new Error(invalid);
  const state = JSON.parse(row.value);
  if (state?.managed?.version !== 1) throw new Error(invalid);
  for (const [items, key] of [[state.managed.actions, 'payloadRef'], [state.managed.sessions, 'contextRef'], [state.dispatches, 'dispatchRef']] as const) {
    if (!Array.isArray(items)) throw new Error(invalid);
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(invalid);
      const ref = item[key];
      if (ref === undefined) continue; // Inline legacy data, or a session without context.
      if (typeof ref !== 'string' || !/^[a-f0-9]{64}$/.test(ref)) throw new Error(invalid);
      refs.add(ref);
    }
  }
  return refs;
}

export function requirePayloads(dataDir: string, refs: Set<string>, verified = new Set<string>()) {
  if (!refs.size) return;
  let dir = dataDir;
  try {
    for (const component of ['orchestration', 'managed-history', 'payloads']) {
      dir = path.join(dir, component);
      if (!requireLocal(dir, true)) throw new Error(missing);
    }
    for (const id of refs) {
      if (verified.has(id)) continue;
      const file = path.join(dir, id + '.json');
      if (!requireLocal(file) || fs.statSync(file).size > 8_000_000 || fileDigest(file) !== id) throw new Error(missing);
      verified.add(id);
    }
  } catch { throw new Error(missing); }
}

/** Read only a verified snapshot. Reconstruct undo WALs on a private copy, never
 * opening the archived original or relying on the volatile shared memory index. */
export function copyPayloads(dataDir: string, copy: RecoveryCopy): Set<string> {
  let temp: string | undefined;
  try {
    let file: string;
    if (copy.previous) {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-undo-'));
      file = path.join(temp, 'previous.sqlite');
      stagePreviousDatabase(dataDir, copy.id, file);
    } else {
      file = path.join(backupPaths(dataDir).copies, copy.id);
      if (!requireLocal(file) || sidecars.some(s => requireLocal(file + s)) || fileDigest(file) !== copy.sha256) throw new Error(invalid);
    }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA trusted_schema=OFF');
      return databasePayloads(db);
    } finally { db.close(); }
  } finally {
    if (temp) {
      for (const suffix of ['', ...sidecars]) {
        const file = path.join(temp, 'previous.sqlite' + suffix);
        if (requireLocal(file)) fs.unlinkSync(file);
      }
      fs.rmdirSync(temp);
    }
  }
}
