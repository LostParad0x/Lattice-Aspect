import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { BACKUP_ID_RE, EXPORT_ID_RE, IMPORT_ID_RE, INCOMING_ID_RE, KEPT_ID_RE } from '../../../shared/collab/lifecycle.js';
import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';

/**
 * Where package 7B keeps its files, all under `<data folder>/collab/lifecycle/`, beside the project stores and never
 * inside one (removing a project's copy never takes its backups or exports with it):
 *
 *   backups/<projectId>/<bk_…>.lattice-backup   encrypted backups, with index.json listing them
 *   exports/<projectId>/<ex_…>.json             portable exports (plain JSON: they are what the person chose to take out)
 *   kept-drafts/<projectId>/<kd_…>.json         drafts kept before leaving or removing a copy
 *   imports/<im_…>.json                         validated imports, inert records (nothing in them is ever run or unpacked)
 *   incoming/<in_…>                             a file the service received for a restore or an import, read once, then removed
 *   retention/<projectId>.json                  the last retention run's report
 *
 * Every name is made here from an id that matched its pattern; nothing a page or a file sends becomes a path.
 */

export const lifecycleDir = (root: string): string => path.join(root, 'lifecycle');

function checked(id: string, re: RegExp, what: string): string {
  if (typeof id !== 'string' || !re.test(id)) throw new Error(`not ${what}`);
  return id;
}
const project = (id: string) => checked(id, SHARED_PROJECT_ID_RE, 'a shared project id');

export const newId = (prefix: 'bk' | 'ex' | 'im' | 'in' | 'kd'): string => `${prefix}_${randomBytes(16).toString('hex')}`;

export const backupsDir = (root: string, projectId: string) => path.join(lifecycleDir(root), 'backups', project(projectId));
export const backupFile = (root: string, projectId: string, backupId: string) => path.join(backupsDir(root, projectId), `${checked(backupId, BACKUP_ID_RE, 'a backup id')}.lattice-backup`);
export const exportsDir = (root: string, projectId: string) => path.join(lifecycleDir(root), 'exports', project(projectId));
export const exportFile = (root: string, projectId: string, exportId: string) => path.join(exportsDir(root, projectId), `${checked(exportId, EXPORT_ID_RE, 'an export id')}.json`);
export const keptFile = (root: string, projectId: string, keptId: string) => path.join(lifecycleDir(root), 'kept-drafts', project(projectId), `${checked(keptId, KEPT_ID_RE, 'a kept drafts id')}.json`);
export const importFile = (root: string, importId: string) => path.join(lifecycleDir(root), 'imports', `${checked(importId, IMPORT_ID_RE, 'an import id')}.json`);
export const incomingFile = (root: string, incomingId: string) => path.join(lifecycleDir(root), 'incoming', checked(incomingId, INCOMING_ID_RE, 'an incoming file id'));
export const retentionFile = (root: string, projectId: string) => path.join(lifecycleDir(root), 'retention', `${project(projectId)}.json`);

/** Writes a file whole: a temporary name beside it, flushed, then renamed over it. */
export function writeWhole(file: string, bytes: Uint8Array | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeSync(fd, typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  try { fs.renameSync(temp, file); } catch (error) { try { fs.rmSync(temp, { force: true }); } catch { /* left for the next run */ } throw error; }
}

/** Reads a file this package wrote, refusing one larger than `max` or one that is not a plain file. */
export function readBounded(file: string, max: number): Buffer | null {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch { return null; }
  if (!stat.isFile()) return null;
  if (stat.size > max) throw Object.assign(new Error('too large'), { code: 'too-large' });
  return fs.readFileSync(file);
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}
