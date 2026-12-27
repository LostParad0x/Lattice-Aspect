import fs from 'node:fs';
import path from 'node:path';
import { coded } from '../lib/http.js';
import { writeDurable, type DurableWriter } from '../orchestration/store.js';
import { isOwner, type Principal } from '../../shared/trust.js';
import type { VaultApproval, VaultDiscard, VaultOwnerRef } from '../../shared/vault-changes.js';

/**
 * The owner's approvals of his vault's changes, and the changes he discarded (2026-11-10; shared/vault-changes.ts):
 * the app's own record, data/vault-changes/approvals.json, never in the vault, with a schema version. Only the owner
 * adds to it (the routes establish who from the listener; this refuses anyone else even from code inside the service).
 *
 * Nothing is dropped from it: an approval is what keeps the changes it covers out of the list of changes to look at, so
 * forgetting one would put them back. It grows with the memory queue, which is kept whole too.
 *
 * A file written by a newer build is left untouched: nothing is read from it (every change shows as not yet approved)
 * and nothing is saved over it. One that cannot be read is set aside and the record starts empty, and that is said.
 * An approval that cannot be saved is not made.
 */
export const APPROVALS_SCHEMA_VERSION = 1;

interface ApprovalsFile { schemaVersion: number; approvals: VaultApproval[]; discards: VaultDiscard[] }

export const ownerRef = (by: Principal): VaultOwnerRef => (by.kind === 'device' ? { kind: 'device', id: by.id } : { kind: 'user' });

export class VaultApprovals {
  readonly file: string;
  private approvals: VaultApproval[] = [];
  private discards: VaultDiscard[] = [];
  /** Change id to the approval that covers it. */
  private covered = new Map<string, string>();
  /** The file was written by a newer build: nothing is read from it or saved over it. */
  unavailable?: string;
  /** What happened to a file that could not be read. */
  recovery?: string;

  constructor(dataDir: string, private readonly now: () => number = Date.now, private readonly writer: DurableWriter = writeDurable) {
    this.file = path.join(dataDir, 'vault-changes', 'approvals.json');
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<ApprovalsFile> | null;
      if (!raw || typeof raw !== 'object' || typeof raw.schemaVersion !== 'number') throw new Error('not an approvals file');
      if (raw.schemaVersion > APPROVALS_SCHEMA_VERSION) {
        this.unavailable = `Your approvals of vault changes were saved by a newer Lattice Aspect (schema ${raw.schemaVersion}). The file is left untouched; in this build every change shows as not yet approved and nothing can be approved or discarded here.`;
        return;
      }
      this.approvals = Array.isArray(raw.approvals) ? raw.approvals.filter(wellFormedApproval) : [];
      this.discards = Array.isArray(raw.discards) ? raw.discards.filter(wellFormedDiscard) : [];
      this.index();
    } catch (error) {
      const aside = `${this.file}.unreadable-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}`;
      let kept = '';
      try { fs.renameSync(this.file, aside); kept = ` It was set aside as ${path.basename(aside)}.`; } catch { /* left where it is; the next good save replaces it */ }
      this.recovery = `Your approvals of vault changes could not be read (${(error as Error).message}), so every change shows as not yet approved.${kept}`;
    }
  }

  private index(): void {
    this.covered.clear();
    // an approval whose commit was refused as stale (the note was committed elsewhere since) covers nothing: its changes are
    // back under Changes for a fresh approval
    for (const a of this.approvals) if (a.commit?.state !== 'stale') for (const n of a.notes) for (const id of n.changes) this.covered.set(id, a.id);
  }

  /** The approval that covers a change, if any. */
  coveredBy(changeId: string): string | undefined { return this.covered.get(changeId); }
  listApprovals(): readonly VaultApproval[] { return this.approvals; }
  listDiscards(): readonly VaultDiscard[] { return this.discards; }
  approval(id: string): VaultApproval | undefined { return this.approvals.find((a) => a.id === id); }
  discard(id: string): VaultDiscard | undefined { return this.discards.find((d) => d.id === id); }

  private save(next: { approvals: VaultApproval[]; discards: VaultDiscard[] }): void {
    this.writer(this.file, JSON.stringify({ schemaVersion: APPROVALS_SCHEMA_VERSION, ...next } satisfies ApprovalsFile));
    this.approvals = next.approvals;
    this.discards = next.discards;
    this.index();
  }

  /** Refuses anyone but the owner, and any change while the file is a newer build's. Called before anything is written. */
  assertWritable(by: Principal | undefined, what: string): void {
    if (!isOwner(by)) throw coded(`Only the owner, at the PC or on a paired device, ${what}. Nothing was changed.`, 'FORBIDDEN');
    if (this.unavailable) throw coded(this.unavailable, 'UNAVAILABLE');
  }

  /** Records an approval; one that cannot be saved is not made. */
  addApproval(by: Principal | undefined, record: VaultApproval): VaultApproval {
    this.assertWritable(by, 'approves changes to his notes');
    const taken = record.notes.flatMap((n) => n.changes).find((id) => this.covered.has(id));
    if (taken) throw coded('One of these changes was already approved. Look at the list again. Nothing was approved.', 'CONFLICT');
    try {
      this.save({ approvals: [...this.approvals, record], discards: this.discards });
    } catch (error) {
      throw coded(`The approval could not be saved (${(error as Error).message}), so nothing was approved.`, 'UNAVAILABLE');
    }
    return record;
  }

  /** Records what "Discard changes" did. The vault was already written by then, so a failure here is said, not undone. */
  addDiscard(by: Principal | undefined, record: VaultDiscard): { saved: boolean; message?: string } {
    this.assertWritable(by, 'discards changes to his notes');
    try {
      this.save({ approvals: this.approvals, discards: [...this.discards, record] });
      return { saved: true };
    } catch (error) {
      return { saved: false, message: `The note was put back, but the record of it could not be saved (${(error as Error).message}), so the History will not list it.` };
    }
  }

  /** What became of an approval in git. The commit was made by then, so a failure to save this is said, not undone. */
  setCommit(by: Principal | undefined, id: string, commit: VaultApproval['commit']): { approval: VaultApproval; saved: boolean; message?: string } {
    this.assertWritable(by, 'records commits of his approvals');
    const at = this.approvals.findIndex((a) => a.id === id);
    if (at < 0) throw coded('That approval is not there.', 'NOT_FOUND');
    const next = { ...this.approvals[at]!, ...(commit ? { commit } : {}) };
    try {
      this.save({ approvals: this.approvals.map((a, i) => (i === at ? next : a)), discards: this.discards });
      return { approval: next, saved: true };
    } catch (error) {
      return { approval: next, saved: false, message: `The approval is recorded, but what git did with it could not be saved (${(error as Error).message}).` };
    }
  }
}

const isStr = (v: unknown, max = 4000): v is string => typeof v === 'string' && v.length <= max;
const wellFormedOwner = (v: unknown): v is VaultOwnerRef => { const r = v as { kind?: unknown; id?: unknown } | null; return !!r && (r.kind === 'user' || (r.kind === 'device' && isStr(r.id, 80))); };
function wellFormedApproval(v: unknown): v is VaultApproval {
  const a = v as Partial<VaultApproval> | null;
  return !!a && isStr(a.id, 100) && isStr(a.at, 40) && isStr(a.summary, 400) && wellFormedOwner(a.by) && Array.isArray(a.notes) && a.notes.every((n) => !!n && isStr(n.path, 1024) && Array.isArray(n.changes) && n.changes.every((c) => isStr(c, 200)));
}
function wellFormedDiscard(v: unknown): v is VaultDiscard {
  const d = v as Partial<VaultDiscard> | null;
  return !!d && isStr(d.id, 100) && isStr(d.at, 40) && isStr(d.path, 1024) && wellFormedOwner(d.by) && Array.isArray(d.undone);
}
