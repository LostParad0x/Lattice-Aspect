import fs from 'node:fs';
import path from 'node:path';
import { localManagedPath } from './path-policy.js';

const RETRY_DELAYS_MS = [50, 100, 200, 400, 750] as const;
const RETRY_WINDOW_MS = 2_000;

export class OpenCodeProbeCleanupError extends Error {
  readonly code = 'UNAVAILABLE';
}

async function stillOwnsStage(root: string, isCurrent: () => boolean | Promise<boolean>): Promise<boolean> {
  try { return localManagedPath(root, false, 0, path.dirname(root), true) === root && await isCurrent(); }
  catch { return false; }
}

/** The caller confirms the probe job ended and supplies a guard for the directory identity recorded at stage creation. */
export async function removeOpenCodeProbeStage(root: string, isCurrent: () => boolean | Promise<boolean>, remove: () => void | Promise<void> = () => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 0 })): Promise<void> {
  const deadline = performance.now() + RETRY_WINDOW_MS;
  for (let attempt = 0; ; attempt++) {
    if (!await stillOwnsStage(root, isCurrent)) throw new OpenCodeProbeCleanupError('Lattice Aspect could not confirm ownership of the disposable OpenCode safety check folder. Verify that the temporary directory is stable and retry. Nothing was sent.');
    if (attempt > 0 && performance.now() >= deadline) break;
    try {
      // A built-in retry would reuse the path without checking the stage identity again.
      await remove();
      return;
    } catch (error) {
      if (error instanceof OpenCodeProbeCleanupError) throw error;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') throw new OpenCodeProbeCleanupError('Lattice Aspect could not remove the disposable OpenCode safety check folder. Check temporary directory access and retry. Nothing was sent.');
    }
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined || performance.now() + delay >= deadline) break;
    await new Promise<void>(resolve => setTimeout(resolve, delay));
  }
  throw new OpenCodeProbeCleanupError('Windows could not remove the disposable OpenCode safety check folder after the runtime ended. Wait for Windows to release the temporary files and retry. If the problem persists, check temporary directory permissions. Nothing was sent.');
}
