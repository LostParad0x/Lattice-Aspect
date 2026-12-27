import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * The one crash-safe file write (2026-11-20, moved here from orchestration/store.ts so every writer gets it): a temporary
 * file beside the target with a random name, created exclusively, written and flushed to disk, then renamed over the
 * target. A crash leaves the old file or the new one, never a half-written or empty one. Windows can refuse the rename
 * for a moment while an indexer or an antivirus has the file open, so a refused rename is tried again a few times. When
 * anything fails the temporary file is removed and the error thrown, so nothing is left beside the target.
 *
 * `backup` copies the current file to `<file>.bak` just before the rename. It is off by default: most callers keep small
 * settings files that need no second copy, and a `.bak` beside each of them would only be clutter. `tempName` names the
 * temporary file when a caller writes into a folder the owner reads (a project folder), so a leftover says who left it.
 */
export interface DurableWriteOptions { backup?: boolean; tempName?: (file: string) => string }

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRIES = 6;
const tempFor = (file: string, opts: DurableWriteOptions) => opts.tempName?.(file) ?? `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
const retryable = (err: unknown) => RETRY_CODES.has((err as NodeJS.ErrnoException).code ?? '');

/** Windows can refuse a rename for a moment while another process (an indexer, an antivirus) has the file open. */
export function renameWithRetry(from: string, to: string, beforeAttempt?: () => void): void {
  for (let attempt = 0; ; attempt++) {
    try {
      beforeAttempt?.();
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= RETRIES || !retryable(err)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
    }
  }
}

/** Write `data` to `file` crash-safely (see above). */
export function writeFileDurable(file: string, data: string | Uint8Array, opts: DurableWriteOptions = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = tempFor(file, opts);
  try {
    const fd = fs.openSync(tmp, 'wx');
    try { if (typeof data === 'string') fs.writeFileSync(fd, data, 'utf8'); else fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (opts.backup && fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
    renameWithRetry(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** The same write without blocking the event loop (a refused rename waits between tries on a timer). */
export async function writeFileDurableAsync(file: string, data: string | Uint8Array, opts: DurableWriteOptions = {}): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = tempFor(file, opts);
  try {
    const fd = await fs.promises.open(tmp, 'wx');
    try { if (typeof data === 'string') await fd.writeFile(data, 'utf8'); else await fd.writeFile(data); await fd.sync(); } finally { await fd.close(); }
    if (opts.backup) { try { await fs.promises.copyFile(file, `${file}.bak`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
    for (let attempt = 0; ; attempt++) {
      try { await fs.promises.rename(tmp, file); break; }
      catch (error) { if (attempt >= RETRIES || !retryable(error)) throw error; await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1))); }
    }
  } catch (error) { await fs.promises.rm(tmp, { force: true }); throw error; }
}
