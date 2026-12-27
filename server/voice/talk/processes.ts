import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../../store.js';
import { inspectWindowsProcess, type ProcessObservation } from '../../agents/managed/windows-process.js';
import type { OwnedProcessIdentity } from '../../../shared/unified.js';

/**
 * The brain's entry in data/voice/processes.json (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package G2), beside the
 * speech server's (speech/host.ts, package C, which owns that file's shape: `{ version: 1, processes: [...] }`). A talk
 * call's brain is a process the service started under its runtime jobs (brain/codex.ts); its identity (pid, creation
 * time, executable) is written here as soon as the brain reports it, before the brain's start has finished, so a crash at
 * any point after the process exists leaves its exact identity behind. The next start of the service ends exactly that
 * process, and only while all three still match (windows-process.ts ends it through one held handle); a pid that now
 * belongs to something else is left alone and its entry dropped. Entries of every other kind are kept exactly as found.
 *
 * An entry is removed when the call has ended only once the process is seen gone; one still there (its stop did not
 * finish) stays for that recovery.
 */
export const BRAIN_PROCESS_KIND = 'voice-brain';

export interface BrainProcessEntry extends OwnedProcessIdentity {
  kind: typeof BRAIN_PROCESS_KIND;
  /** The brain's runtime (codex, claude). */
  runtime: string;
  /** The call it answered. */
  callId: string;
  startedAt: string;
  /** The service process that started it. */
  service: number;
}

/** An exact-identity look at a process, ending it when `end` is true and it still matches (windows-process.ts). */
export type TalkProcessInspect = (pid: number, expected: OwnedProcessIdentity, end: boolean) => Promise<ProcessObservation>;

const same = (a: { pid?: unknown; createdAt?: unknown }, b: OwnedProcessIdentity) => a.pid === b.pid && a.createdAt === b.createdAt;

function isBrainEntry(e: unknown): e is BrainProcessEntry {
  const x = e as Partial<BrainProcessEntry> | null;
  return !!x && typeof x === 'object' && x.kind === BRAIN_PROCESS_KIND && Number.isSafeInteger(x.pid) && (x.pid as number) > 0
    && typeof x.createdAt === 'string' && /^\d{1,20}$/.test(x.createdAt) && typeof x.executable === 'string' && path.win32.isAbsolute(x.executable) && x.executable.length <= 32768;
}

export class TalkProcessLedger {
  readonly file: string;
  private readonly inspect: TalkProcessInspect;

  constructor(dataDir: string, inspect?: TalkProcessInspect) {
    this.file = path.join(dataDir, 'voice', 'processes.json');
    this.inspect = inspect ?? ((pid, expected, end) => inspectWindowsProcess(pid, expected, end));
  }

  /** Every entry as found (any kind); [] when the file is missing, unreadable or of another version. */
  private readAll(): unknown[] {
    try {
      if (!fs.existsSync(this.file)) return [];
      const r = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: unknown; processes?: unknown };
      return r.version === 1 && Array.isArray(r.processes) ? r.processes : [];
    } catch {
      return [];
    }
  }

  private write(processes: unknown[]): void {
    try { writeJsonAtomic(this.file, { version: 1, processes }); } catch { /* the next write tries again; recovery then has less to go on */ }
  }

  /** The brain entries now in the file. */
  brains(): BrainProcessEntry[] { return this.readAll().filter(isBrainEntry); }

  /** A brain's process identity, written at once (replacing an entry of the same process). */
  record(identity: OwnedProcessIdentity, meta: { runtime: string; callId: string }): void {
    const rest = this.readAll().filter((e) => !(isBrainEntry(e) && same(e, identity)));
    this.write([...rest, { kind: BRAIN_PROCESS_KIND, pid: identity.pid, createdAt: identity.createdAt, executable: identity.executable, runtime: meta.runtime, callId: meta.callId, startedAt: new Date().toISOString(), service: process.pid } satisfies BrainProcessEntry]);
  }

  /**
   * The call is done with this brain: its entry goes once the process is seen gone (or its pid is someone else's now).
   * True when it was removed; an entry whose process is still there, or cannot be looked at, stays for recovery.
   */
  async release(identity: OwnedProcessIdentity): Promise<boolean> {
    const seen = await this.inspect(identity.pid, identity, false).catch((): ProcessObservation => ({ state: 'inaccessible' }));
    if (seen.state !== 'gone' && seen.state !== 'reused') return false;
    this.drop(identity);
    return true;
  }

  private drop(identity: OwnedProcessIdentity): void {
    const all = this.readAll();
    const rest = all.filter((e) => !(isBrainEntry(e) && same(e, identity)));
    if (rest.length !== all.length) this.write(rest);
  }

  /**
   * Ends every brain a previous run of the service left behind, by its exact identity only. `keep` names identities that
   * belong to this run (never ended here). Entries of other kinds are kept as found.
   */
  async recover(keep: (e: OwnedProcessIdentity) => boolean = () => false): Promise<{ ended: number; dropped: number; kept: number }> {
    let ended = 0, dropped = 0, kept = 0;
    for (const e of this.brains()) {
      if (keep(e)) continue;
      const seen = await this.inspect(e.pid, { pid: e.pid, createdAt: e.createdAt, executable: e.executable }, true).catch((): ProcessObservation => ({ state: 'inaccessible' }));
      // gone: ended now (the identity matched) or already gone; reused: someone else's process, left alone
      if (seen.state === 'gone') { if (seen.identity) ended += 1; else dropped += 1; this.drop(e); continue; }
      if (seen.state === 'reused') { dropped += 1; this.drop(e); continue; }
      kept += 1;
    }
    return { ended, dropped, kept };
  }
}
