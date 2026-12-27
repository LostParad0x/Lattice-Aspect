import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { FsPort } from './ports.js';

/**
 * One bridge per state folder (4B.md, "Fix pass 3", item 9). Two bridges writing one `bridge.json` would each overwrite
 * the other's record, and with it the witness the one rule depends on. The lock is a file, `bridge.lock`, holding the
 * process id, the computer's name and a random token, created atomically (a hard link from a temporary file, which fails
 * when the name is taken) so it is never seen half written. A lock is taken over only when it is provably stale: left by
 * a process on this computer that is no longer running, or by an earlier bridge in this same process that let go of it
 * without removing it. A lock from another computer (a state folder on a shared drive) is never taken over.
 */

export interface LockHolder { pid: number; host: string; token: string; at: number }

/** The coded refusal `start` throws when another bridge holds the state folder. */
export class StateFolderInUse extends Error {
  readonly code = 'BRIDGE_STATE_IN_USE';
  readonly stateDir: string;
  readonly holder: LockHolder | null;
  constructor(stateDir: string, holder: LockHolder | null) {
    super(holder
      ? `Another bridge (process ${holder.pid} on ${holder.host}) is using the state folder ${stateDir}.`
      : `Another bridge is using the state folder ${stateDir}.`);
    this.stateDir = stateDir;
    this.holder = holder;
  }
}

/** The locks this process holds, by lock file (case folded on Windows), so a second bridge in the same process is refused too. */
const HELD = new Map<string, string>();
const keyOf = (file: string): string => (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file));

/** An empty or unreadable lock this old is a creation that never finished. */
const UNREADABLE_STALE_MS = 60_000;

export interface StateLock { release(): Promise<void> }

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readHolder(fsp: FsPort, file: string): Promise<LockHolder | null> {
  try {
    const v = JSON.parse(Buffer.from(await fsp.readFile(file)).toString('utf8')) as Partial<LockHolder>;
    return typeof v.pid === 'number' && typeof v.host === 'string' && typeof v.token === 'string' ? { pid: v.pid, host: v.host, token: v.token, at: Number(v.at) || 0 } : null;
  } catch { return null; }
}

export async function acquireStateLock(fsp: FsPort, dir: string): Promise<StateLock> {
  const file = path.join(dir, 'bridge.lock');
  const key = keyOf(file);
  if (HELD.has(key)) throw new StateFolderInUse(dir, { pid: process.pid, host: os.hostname(), token: HELD.get(key)!, at: 0 });
  const token = randomBytes(8).toString('hex');
  const body = new Uint8Array(Buffer.from(JSON.stringify({ pid: process.pid, host: os.hostname(), token, at: Date.now() } satisfies LockHolder), 'utf8'));
  for (let attempt = 0; ; attempt++) {
    const tmp = path.join(dir, `.bridge.lock.${token}.tmp`);
    await fsp.writeDurable(tmp, body, {});
    let code = '';
    try { await fsp.link(tmp, file); } catch (error) { code = (error as NodeJS.ErrnoException).code ?? 'error'; }
    await fsp.remove(tmp).catch(() => undefined);
    if (code !== '' && code !== 'EEXIST') {
      // No hard links on this volume: an exclusive create gives the same "only one wins", then the body is written.
      try { await fsp.createExclusive(file); code = ''; await fsp.writeDurable(file, body, {}); } catch (error) { code = (error as NodeJS.ErrnoException).code ?? 'error'; }
      if (code !== '' && code !== 'EEXIST') throw Object.assign(new Error(`The state folder ${dir} could not be locked (${code}).`), { code });
    }
    if (code === '') {
      HELD.set(key, token);
      return { release: () => release(fsp, file, key, token) };
    }
    const holder = await readHolder(fsp, file);
    let stale = false;
    if (holder) stale = holder.host === os.hostname() && (holder.pid === process.pid ? HELD.get(key) !== holder.token : !alive(holder.pid));
    else {
      try { stale = Date.now() - (await fsp.stat(file)).mtimeMs > UNREADABLE_STALE_MS; } catch { stale = false; }
    }
    if (!stale || attempt > 0) throw new StateFolderInUse(dir, holder);
    // Taken over only if it is still the same stale lock (another bridge may have taken it over first).
    const again = await readHolder(fsp, file);
    if ((again?.token ?? null) !== (holder?.token ?? null)) throw new StateFolderInUse(dir, again);
    await fsp.remove(file);
  }
}

async function release(fsp: FsPort, file: string, key: string, token: string): Promise<void> {
  if (HELD.get(key) !== token) return;
  HELD.delete(key);
  // Removed only while it is still this bridge's own lock.
  if ((await readHolder(fsp, file))?.token === token) await fsp.remove(file).catch(() => undefined);
}
