import fs from 'node:fs';
import path from 'node:path';
import { coded } from '../lib/http.js';
import { writeDurable, type DurableWriter } from '../orchestration/store.js';
import { isOwner, type Principal } from '../../shared/trust.js';
import type { WritebackMode, WritebackStatus } from '../../shared/types.js';

/**
 * The owner's standing choice for his agents' proposed changes to his notes (owner, 2026-11-10; docs/TRUST-MODEL.md,
 * section 9): 'ask', each change waits for his approval in Memory review, as before; or 'apply', the app applies an
 * allowed proposal at once, through the vault's one write that keeps the version it replaces, with an undo. A new
 * installation is 'ask'.
 *
 * Kept in the app's own state, data/trust/writeback.json, never in the vault, with a schema version. Only the owner
 * changes it (the route establishes who from the listener; this refuses anyone else even from code inside the service).
 * One written by a newer build is left untouched and reads as 'ask'; one that cannot be read is set aside and reads as
 * 'ask'. Turning it on that cannot be saved is not turned on; turning it off holds at once even when it cannot be saved.
 */
export const WRITEBACK_SCHEMA_VERSION = 1;

type OwnerRef = NonNullable<WritebackStatus['setBy']>;
interface WritebackFile { schemaVersion: number; mode: WritebackMode; setAt: string; setBy: OwnerRef }

const refFrom = (v: unknown): OwnerRef | undefined => {
  const r = v as { kind?: unknown; id?: unknown } | null;
  if (!r || typeof r !== 'object') return undefined;
  if (r.kind === 'user') return { kind: 'user' };
  return r.kind === 'device' && typeof r.id === 'string' && r.id.length > 0 && r.id.length <= 80 ? { kind: 'device', id: r.id } : undefined;
};

export class WritebackSetting {
  readonly file: string;
  private state?: { mode: WritebackMode; setAt: string; setBy: OwnerRef };
  /** The file was written by a newer build: it reads as 'ask' and nothing is saved over it. */
  unavailable?: string;
  /** What happened to a file that could not be read. */
  recovery?: string;
  /** Turned off in memory, but that could not be saved. */
  unsaved?: string;

  constructor(dataDir: string, private readonly now: () => number = Date.now, private readonly writer: DurableWriter = writeDurable) {
    this.file = path.join(dataDir, 'trust', 'writeback.json');
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<WritebackFile> | null;
      if (!raw || typeof raw !== 'object' || typeof raw.schemaVersion !== 'number') throw new Error('not a writeback file');
      if (raw.schemaVersion > WRITEBACK_SCHEMA_VERSION) {
        this.unavailable = `The choice for your agents' changes was saved by a newer Lattice Aspect (schema ${raw.schemaVersion}). It is left untouched; in this build each change waits for your approval and the choice cannot be changed.`;
        return;
      }
      const setBy = refFrom(raw.setBy), setAt = typeof raw.setAt === 'string' && raw.setAt.length <= 40 && Number.isFinite(Date.parse(raw.setAt)) ? raw.setAt : undefined;
      // anything but a well-formed 'apply' reads as 'ask': the safe direction
      if (raw.mode === 'apply' && setBy && setAt) this.state = { mode: 'apply', setAt, setBy };
      else if (raw.mode === 'ask' && setBy && setAt) this.state = { mode: 'ask', setAt, setBy };
      else if (raw.mode !== 'ask') this.recovery = 'The choice for your agents\' changes was not well formed, so each change waits for your approval.';
    } catch (error) {
      const aside = `${this.file}.unreadable-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`;
      let kept = '';
      try { fs.renameSync(this.file, aside); kept = ` It was set aside as ${path.basename(aside)}.`; } catch { /* left where it is; the next good save replaces it */ }
      this.recovery = `The choice for your agents' changes could not be read (${(error as Error).message}), so each change waits for your approval.${kept}`;
    }
  }

  /** The mode in force now: 'ask' unless the owner turned 'apply' on, and always 'ask' while the file is a newer build's. */
  mode(): WritebackMode { return this.unavailable ? 'ask' : this.state?.mode ?? 'ask'; }

  status(): WritebackStatus {
    const s = this.unavailable ? undefined : this.state;
    return {
      mode: this.mode(), ...(s ? { setAt: s.setAt, setBy: s.setBy } : {}),
      ...(this.unavailable ? { unavailable: this.unavailable } : {}), ...(this.recovery ? { recovery: this.recovery } : {}), ...(this.unsaved ? { unsaved: this.unsaved } : {}),
    };
  }

  /** The owner's change. Returns the mode it replaced, or undefined when nothing changed. */
  set(by: Principal | undefined, mode: WritebackMode): { from: WritebackMode } | undefined {
    if (!isOwner(by)) throw coded('Only the owner, at the PC or on a paired device, chooses how his agents\' changes reach his notes. Nothing was changed.', 'FORBIDDEN');
    if (mode !== 'ask' && mode !== 'apply') throw coded('The choice is "ask" or "apply".', 'BAD_REQUEST');
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
    const from = this.mode();
    if (from === mode && !this.unsaved) return undefined;
    const before = this.state, next = { mode, setAt: new Date(this.now()).toISOString(), setBy: (by.kind === 'user' ? { kind: 'user' } : { kind: 'device', id: by.id }) as OwnerRef };
    this.state = next;
    try {
      this.writer(this.file, JSON.stringify({ schemaVersion: WRITEBACK_SCHEMA_VERSION, ...next } satisfies WritebackFile));
      this.unsaved = undefined;
    } catch (error) {
      // turning it on that could not be saved is not turned on; turning it off holds now and says it was not saved
      if (mode === 'apply') {
        this.state = before;
        throw coded(`The choice could not be saved (${(error as Error).message}), so your agents' changes still wait for your approval.`, 'UNAVAILABLE');
      }
      this.unsaved = 'Each change waits for your approval for now, but that could not be saved: after a restart your agents\' changes would be applied at once again. Choose it again once the data folder can be written.';
      throw coded(`${this.unsaved} (${(error as Error).message})`, 'UNAVAILABLE');
    }
    return { from };
  }
}
