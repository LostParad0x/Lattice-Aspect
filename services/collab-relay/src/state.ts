import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys';
import type { PrivateKey } from '@libp2p/interface';
import type { Logger } from './log.js';

/**
 * The state folder. Its layout (docs/collab/operators/OPERATE.md repeats it):
 *
 *   VERSION                 the layout version, "1"
 *   identity/relay.key      the relay's libp2p identity (an Ed25519 private key, protobuf), readable by the service only
 *   grants/issued.json      what each issued grant is (id, label, expiry, limits, bound peers); never the token itself
 *   grants/revoked.json     revoked grant ids and when
 *   records/<sha256>.json   one rendezvous record each, named by the SHA-256 of its handle, never by the handle
 *   run/heartbeat           written every few seconds while the service runs, so a restore can refuse to run under it
 *   run/budgets.json        relayed bytes per grant id over the budget window (src/budgets.ts); not in backups
 *
 * Nothing in it is project content. The identity key and the grant list are what a backup is for; records live at most
 * a day and may be left out of one.
 */
export const STATE_VERSION = '1';
export const FILE_MODE = 0o600;
export const DIR_MODE = 0o700;

export const statePaths = (dir: string) => ({
  version: path.join(dir, 'VERSION'),
  identity: path.join(dir, 'identity', 'relay.key'),
  issued: path.join(dir, 'grants', 'issued.json'),
  revoked: path.join(dir, 'grants', 'revoked.json'),
  records: path.join(dir, 'records'),
  heartbeat: path.join(dir, 'run', 'heartbeat'),
  budgets: path.join(dir, 'run', 'budgets.json'),
  probe: path.join(dir, 'run', 'ready-probe'),
});

/** Creates the folder and its subfolders with owner-only access, and writes VERSION; refuses a newer layout. */
export function ensureStateDir(dir: string): void {
  for (const sub of ['', 'identity', 'grants', 'records', 'run']) fs.mkdirSync(path.join(dir, sub), { recursive: true, mode: DIR_MODE });
  const p = statePaths(dir);
  if (fs.existsSync(p.version)) {
    const found = fs.readFileSync(p.version, 'utf8').trim();
    if (found !== STATE_VERSION) throw new Error(`The state folder has layout version ${found}; this build reads version ${STATE_VERSION}. Use the build that wrote it, or restore a backup made by this one.`);
  } else writeFileAtomic(p.version, `${STATE_VERSION}\n`);
}

/**
 * A crash-safe write: a temporary file beside the target, created exclusively with owner-only access, written, flushed
 * and renamed over the target. A crash leaves the old file or the new one, never half of one. (The app's own
 * server/lib/durable-write.ts does the same; this service is its own package and cannot import it.)
 */
export function writeFileAtomic(file: string, data: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'wx', FILE_MODE);
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    renameRetry(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/** The same write without blocking the event loop, for the rendezvous store's request path. */
export async function writeFileAtomicAsync(file: string, data: string | Uint8Array): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: DIR_MODE });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    const fd = await fs.promises.open(tmp, 'wx', FILE_MODE);
    try { await fd.writeFile(data); await fd.sync(); } finally { await fd.close(); }
    for (let attempt = 0; ; attempt++) {
      try { await fs.promises.rename(tmp, file); break; }
      catch (error) { if (attempt >= 5 || !retryable(error)) throw error; await new Promise((r) => setTimeout(r, 15 * (attempt + 1))); }
    }
  } catch (error) {
    await fs.promises.rm(tmp, { force: true });
    throw error;
  }
}

// Windows refuses a rename for a moment while an indexer or antivirus has the file open; Linux never does
const retryable = (error: unknown) => ['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '');
function renameRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; }
    catch (error) { if (attempt >= 5 || !retryable(error)) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1)); }
  }
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw new Error(`${path.basename(file)} in the state folder could not be read: ${(error as Error).message}`); }
}

/**
 * The relay's identity key: loaded from the state folder, or created there on first start. On a POSIX host a key file
 * that others can read is narrowed to owner-only and said so, since anyone holding it can pose as this relay.
 */
export async function loadOrCreateIdentity(dir: string, log?: Logger): Promise<{ key: PrivateKey; created: boolean }> {
  const file = statePaths(dir).identity;
  if (fs.existsSync(file)) {
    if (process.platform !== 'win32') {
      const mode = fs.statSync(file).mode & 0o777;
      if (mode & 0o077) { fs.chmodSync(file, FILE_MODE); log?.warn('the relay identity key was readable by others; narrowed to the service account', { mode: mode.toString(8) }); }
    }
    return { key: privateKeyFromProtobuf(fs.readFileSync(file)), created: false };
  }
  const key = await generateKeyPair('Ed25519');
  writeFileAtomic(file, privateKeyToProtobuf(key));
  return { key, created: true };
}

/** The heartbeat a running service keeps, so that restore can tell it would be writing under a live service. */
export function writeHeartbeat(dir: string, startedAt: number): void {
  writeFileAtomic(statePaths(dir).heartbeat, JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date(startedAt).toISOString(), at: new Date().toISOString() }));
}

export function heartbeatAgeMs(dir: string, now = Date.now()): number | undefined {
  try { return now - fs.statSync(statePaths(dir).heartbeat).mtimeMs; } catch { return undefined; }
}

/** True when the state folder can be written: what readiness reports. */
export function stateWritable(dir: string): boolean {
  const probe = statePaths(dir).probe;
  try { writeFileAtomic(probe, String(Date.now())); fs.rmSync(probe, { force: true }); return true; } catch { return false; }
}

// ---- backup and restore -------------------------------------------------------------------------------------------

export const BACKUP_FORMAT = 'lattice-collab-relay-backup';

export interface BackupFile { format: typeof BACKUP_FORMAT; version: 1; stateVersion: string; createdAt: string; files: Record<string, string> }

/**
 * A backup is one JSON file holding each state file base64-encoded under its path in the folder. It holds the relay's
 * identity key, so it is written owner-only and must be kept like a secret. The signing secrets are configuration, not
 * state, and are never in it.
 */
export function createBackup(dir: string, opts: { records?: boolean } = {}): BackupFile {
  const files: Record<string, string> = {};
  const add = (rel: string) => { const abs = path.join(dir, rel); if (fs.existsSync(abs)) files[rel.split(path.sep).join('/')] = fs.readFileSync(abs).toString('base64'); };
  add('VERSION');
  add(path.join('identity', 'relay.key'));
  add(path.join('grants', 'issued.json'));
  add(path.join('grants', 'revoked.json'));
  if (opts.records !== false && fs.existsSync(statePaths(dir).records)) {
    for (const name of fs.readdirSync(statePaths(dir).records)) if (/^[0-9a-f]{64}\.json$/.test(name)) add(path.join('records', name));
  }
  return { format: BACKUP_FORMAT, version: 1, stateVersion: STATE_VERSION, createdAt: new Date().toISOString(), files };
}

const RESTORABLE = /^(VERSION|identity\/relay\.key|grants\/(issued|revoked)\.json|records\/[0-9a-f]{64}\.json)$/;

/**
 * Restores a backup into the state folder. Refuses when the folder already holds an identity (unless `force`), when the
 * service looks alive (a heartbeat in the last 30 seconds, unless `force`), when the backup is of another layout, and
 * when any path in it is not one the layout names, so a crafted file cannot write outside the folder.
 */
export function restoreBackup(dir: string, backup: unknown, opts: { force?: boolean; now?: number } = {}): { restored: number } {
  const b = backup as Partial<BackupFile>;
  if (!b || b.format !== BACKUP_FORMAT || b.version !== 1 || typeof b.files !== 'object' || !b.files) throw new Error('This is not a relay backup file.');
  if (b.stateVersion !== STATE_VERSION) throw new Error(`The backup is of state layout ${b.stateVersion}; this build reads ${STATE_VERSION}.`);
  for (const rel of Object.keys(b.files)) if (!RESTORABLE.test(rel)) throw new Error(`The backup names a path the state layout does not have: ${rel.slice(0, 80)}`);
  const age = heartbeatAgeMs(dir, opts.now);
  if (!opts.force && age !== undefined && age < 30_000) throw new Error('The service appears to be running on this state folder (its heartbeat is recent). Stop it first, or pass --force.');
  if (!opts.force && fs.existsSync(statePaths(dir).identity)) throw new Error('The state folder already holds a relay identity. Restore into an empty folder, or pass --force to replace it.');
  ensureStateDir(dir);
  let restored = 0;
  for (const [rel, data] of Object.entries(b.files)) {
    if (typeof data !== 'string') throw new Error(`The backup entry ${rel} is not base64 text.`);
    writeFileAtomic(path.join(dir, ...rel.split('/')), Buffer.from(data, 'base64'));
    restored++;
  }
  return { restored };
}
