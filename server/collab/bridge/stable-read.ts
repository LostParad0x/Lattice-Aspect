import { bytesHash } from './docs-adapter.js';
import type { FsPort } from './ports.js';

/**
 * A stable, complete read (BRIEF 7.2 step 1). One watcher notification is never trusted: the file's size and modification
 * time must stay the same across a short settle window, the bytes read must be as many as the file holds, and the file
 * must not have changed while it was read. A read that never settles is reported, never taken as content. Errors that an
 * antivirus, an indexer or an editor holding the file cause on Windows (EBUSY, EPERM, EACCES) are retried with backoff
 * and then reported as a recoverable state. Node opens the file with read, write and delete sharing, so an editor that
 * still holds it open is tolerated.
 *
 * Modification times only decide whether to wait longer; whether content changed is decided by its hash.
 */

export interface StableReadTiming {
  settleMs: number;
  /** Reads that found the file still changing, before it is reported unstable. */
  retries: number;
  /** Lock errors in a row before the file is reported locked. */
  lockRetries: number;
  lockBackoffMs: number;
}

export type StableRead =
  /** `bytes` is null for a file larger than `maxBytes`: it was hashed as a stream and never held in memory. */
  | { kind: 'content'; bytes: Uint8Array | null; hash: string; size: number; mtimeMs: number }
  | { kind: 'missing' }
  | { kind: 'unstable'; detail: string }
  | { kind: 'locked'; code: string }
  | { kind: 'not-a-file' };

const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const code = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? '';

/**
 * `maxBytes` is the most read into memory: a larger file (a video a project path happens to name) is hashed as a stream
 * instead, with the same stability checks around it, so its size never decides how much memory the bridge uses.
 */
export async function stableRead(fsp: FsPort, abs: string, timing: StableReadTiming, sleep: (ms: number) => Promise<void>, maxBytes: number): Promise<StableRead> {
  let locks = 0;
  let changing = 0;
  let missingOnce = false;
  for (;;) {
    try {
      const s1 = await fsp.stat(abs);
      if (!s1.isFile()) return { kind: 'not-a-file' };
      await sleep(timing.settleMs);
      const s2 = await fsp.stat(abs);
      if (s1.size !== s2.size || s1.mtimeMs !== s2.mtimeMs || s1.ino !== s2.ino) {
        if (++changing > timing.retries) return { kind: 'unstable', detail: 'The file kept changing while it was read.' };
        continue;
      }
      if (s2.size > maxBytes) {
        const streamed = await fsp.hashFile(abs);
        const s3 = await fsp.stat(abs);
        if (streamed.size !== s3.size || s3.size !== s2.size || s3.mtimeMs !== s2.mtimeMs || s3.ino !== s2.ino) {
          if (++changing > timing.retries) return { kind: 'unstable', detail: 'The file was not read whole: it changed during the read.' };
          continue;
        }
        return { kind: 'content', bytes: null, hash: streamed.hash, size: streamed.size, mtimeMs: s3.mtimeMs };
      }
      // A bounded read: a file that grew past the limit between the stat above and this read comes back with one byte too
      // many instead of whole, and is looked at again (then hashed as a stream).
      const bytes = await fsp.readFile(abs, maxBytes);
      const s3 = await fsp.stat(abs);
      if (bytes.byteLength > maxBytes || bytes.byteLength !== s3.size || s3.size !== s2.size || s3.mtimeMs !== s2.mtimeMs || s3.ino !== s2.ino) {
        // A partial or overlong read: an editor was still writing, or replaced the file while it was read.
        if (++changing > timing.retries) return { kind: 'unstable', detail: 'The file was not read whole: it changed during the read.' };
        continue;
      }
      return { kind: 'content', bytes, hash: bytesHash(bytes), size: bytes.byteLength, mtimeMs: s3.mtimeMs };
    } catch (error) {
      const c = code(error);
      if (c === 'ENOENT') {
        // Save-by-rename and delete-then-create leave the name empty for a moment: look once more after the window.
        if (missingOnce) return { kind: 'missing' };
        missingOnce = true;
        await sleep(timing.settleMs);
        continue;
      }
      if (c === 'EISDIR') return { kind: 'not-a-file' };
      if (LOCK_CODES.has(c)) {
        if (++locks > timing.lockRetries) return { kind: 'locked', code: c };
        await sleep(timing.lockBackoffMs * 2 ** (locks - 1));
        continue;
      }
      throw error;
    }
  }
}
