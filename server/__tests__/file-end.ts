/**
 * Work that must finish after a test file's last test, pass or fail. Helpers register what they open (testApp's
 * contexts); temp-sandbox.ts runs it, newest first, before it removes the file's TEMP, so services stop their timers
 * and release their files and child processes first. Importing this module has no side effects.
 */
const pending: Array<() => unknown> = [];

export function atFileEnd(fn: () => unknown): void {
  pending.push(fn);
}

/** Runs the registered work newest first. Each step is bounded and runs even if one before it failed; failures are returned. */
export async function runFileEnd(limitMs: number): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const fn of pending.splice(0).reverse()) {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`file-end step did not finish within ${limitMs} ms`)), limitMs); });
    try { await Promise.race([Promise.resolve().then(fn), limit]); }
    catch (error) { errors.push(error); }
    finally { clearTimeout(timer); }
  }
  return errors;
}
