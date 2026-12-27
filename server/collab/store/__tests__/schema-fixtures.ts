import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { STORE_MIGRATIONS } from '../database.js';

/**
 * Builds a project database exactly as an older schema left it, by running the store's own migrations up to `version`
 * and nothing after (store fix pass 3). The folder and the data marker must exist (open and close the store once
 * first); any database already there is replaced. The caller gets the open connection to fill with rows, and closes it.
 */
export function databaseAtVersion(dbFile: string, projectId: string, version: number): DatabaseSync {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbFile}${suffix}`, { force: true });
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  for (let v = 0; v < version; v++) {
    const step = STORE_MIGRATIONS[v]!;
    if (typeof step === 'string') db.exec(step); else step(db);
    if (v === 0) {
      const put = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
      put.run('projectId', projectId); put.run('createdAt', '1'); put.run('dedupFloor', '0');
    }
  }
  db.exec(`PRAGMA user_version = ${version}`);
  return db;
}
