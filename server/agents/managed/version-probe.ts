import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertProcessScopeOpen, trackProcess } from '../../lib/process-scope.js';
import { endOwnedChild, spawnArgs, type ResolvedBinary } from '../../providers/common.js';

/**
 * The `--version` check at a crew runtime's turn start (Grok, Antigravity), off the event loop (Herdr H5,
 * 2026-11-07; agent A R5 of the Herdr review). It used to be a spawnSync with a 15-30 s limit on the turn's path, which
 * held the service's whole event loop (and the desktop app's main process) for as long as the CLI took to answer.
 *
 * Now it runs asynchronously under the same limit, and a definitive answer is kept for the service's lifetime, keyed by
 * the runtime, the command, the environment and the size and modification time of every file of the binary's chain (the
 * executable, an unwrapped npm entry, launcher files), so a self-updated CLI is checked again at its next turn. A turn
 * whose binary was already checked decides synchronously, exactly as before (the same message, refused before any
 * process). Only an answer from a process that ran and exited by itself (code 0, something reported) is kept: a timeout,
 * a start failure or an error exit is checked again next time, as before.
 *
 * Review of 2026-11-11: what it printed is its stdout, or its stderr when stdout is empty (agy already prints its help on
 * stderr; a release that moved --version there would otherwise be refused on every turn); and a command wrapper (.cmd or
 * .bat not unwrapped), whose children a time limit cannot end, is never started (runCli refuses it the same way; a
 * managed turn refuses it anyway, binary-identity.ts), with reason saying so.
 */
export interface VersionProbe { stdout: string; definitive: boolean; reason?: string }
/** Why a command wrapper is not asked its version (the same words as a help page's). */
export const WRAPPER_NOT_ASKED = 'it is a command wrapper (.cmd or .bat) whose process tree Lattice Aspect cannot end at a time limit, so it was not started; point the setting at its executable or its npm entry';

const answers = new Map<string, string>();
const running = new Map<string, Promise<VersionProbe>>();
const OUTPUT_CAP = 64 * 1024;

/** The cache key for this binary as it is on disk now; undefined when a file of its chain cannot be read (never cached). */
export function probeKey(runtime: string, bin: ResolvedBinary, env: NodeJS.ProcessEnv): string | undefined {
  const sp = spawnArgs(bin, ['--version']);
  const files = [...new Set([bin.path, ...(bin.prefixArgs ?? []).filter((p) => path.isAbsolute(p)), ...(bin.identityFiles ?? [])])];
  const stamps: string[] = [];
  for (const file of files) {
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) return undefined;
      stamps.push(`${file.toLowerCase()}|${st.size}|${st.mtimeMs}`);
    } catch {
      return undefined;
    }
  }
  const environment = createHash('sha256').update(JSON.stringify(Object.entries(env).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))).digest('hex');
  return JSON.stringify([runtime, sp.file, sp.argv, sp.shell, stamps, environment]);
}

/** The kept answer for this key, if any (synchronous: a turn start decides with it at once). */
export function cachedVersion(key: string | undefined): string | undefined {
  return key === undefined ? undefined : answers.get(key);
}

/** Runs `<bin> --version` asynchronously under timeoutMs; one run per key at a time. Never rejects. */
export function probeVersion(key: string | undefined, bin: ResolvedBinary, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<VersionProbe> {
  const kept = cachedVersion(key);
  if (kept !== undefined) return Promise.resolve({ stdout: kept, definitive: true });
  const shared = key === undefined ? undefined : running.get(key);
  if (shared) return shared;
  const work = probeVersionOnce(bin, env, timeoutMs).then((result) => {
    if (key !== undefined && result.definitive) answers.set(key, result.stdout);
    return result;
  }).finally(() => { if (key !== undefined) running.delete(key); });
  if (key !== undefined) running.set(key, work);
  return work;
}

/** An independent probe can be cancelled without affecting another caller's turn or its cache. */
export function probeVersionOnce(bin: ResolvedBinary, env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal): Promise<VersionProbe> {
  if (signal?.aborted) return Promise.resolve({ stdout: '', definitive: false });
  if (bin.needsShell) return Promise.resolve({ stdout: '', definitive: false, reason: WRAPPER_NOT_ASKED });
  return new Promise((resolve) => {
    let stdout = '', stderr = '', settled = false;
    // what it printed: stdout, or stderr when stdout is empty
    const settle = (exitedWell: boolean) => { if (settled) return; settled = true; clearTimeout(timer); if (cancel) signal?.removeEventListener('abort', cancel); const printed = stdout.trim() ? stdout : stderr; resolve({ stdout: printed, definitive: exitedWell && printed.trim().length > 0 }); };
    let timer: NodeJS.Timeout | undefined, cancel: (() => void) | undefined;
    try {
      assertProcessScopeOpen();
      const v = spawnArgs(bin, ['--version']);
      // stdin is a pipe closed at once, as spawnSync gave it
      const child = spawn(v.file, v.argv, { env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
      trackProcess(child, () => endOwnedChild(child));
      child.stdin.on('error', () => undefined);
      child.stdin.end();
      // the limit really ends the wait: a descendant that keeps the pipe open is not waited for
      cancel = () => {
        try { endOwnedChild(child); } catch { /* not ended here; the process scope still holds it */ }
        child.stdout.destroy(); child.stderr.destroy();
        settle(false);
      };
      timer = setTimeout(cancel, timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d: string) => { if (stdout.length < OUTPUT_CAP) stdout = (stdout + d).slice(0, OUTPUT_CAP); });
      child.stderr.on('data', (d: string) => { if (stderr.length < OUTPUT_CAP) stderr = (stderr + d).slice(0, OUTPUT_CAP); });
      child.on('error', () => settle(false));
      child.on('close', (code) => settle(code === 0));
    } catch {
      settle(false);
    }
  });
}

/** For tests: forget every kept answer. */
export function forgetVersionProbes(): void {
  answers.clear();
}
