import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store.js';
import { coded } from '../lib/http.js';
import { connectionApplies, scopeWords, validateManifest, EVERYONE, type ConnectionChange, type ConnectionChangeKind, type ConnectionManifest, type ConnectionRecord, type ConnectionScope, type ConnectionWho, type InstallRecord } from '../../shared/connections.js';

/**
 * The Connections registry (upgrade plan 4b.1, 2026-11-10; shared/connections.ts): the connections that are known here,
 * each with its manifest, whether it is on, for whom, when and by whom it was turned on, and a record of every change.
 * It lives in data/connections.json, written whole and atomically.
 *
 * Reading is free. Every change (adding, turning on or off, changing who it is on for, recording an install or a removal)
 * comes through a route that holds the page key and this start's approval token (connections/routes.ts); the registry
 * itself only keeps and records. The decision function `for` is the one thing other code asks.
 */
const FILE = 'connections.json';
const KEEP_CHANGES = 1000;
interface State { version: 1; records: ConnectionRecord[]; changes: ConnectionChange[] }

export class ConnectionsRegistry {
  private state: State;
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, FILE);
    this.state = this.load();
  }

  private load(): State {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<State>;
      // a record whose manifest this build cannot read is dropped from use, never rewritten until the next change
      const records = (Array.isArray(raw.records) ? raw.records : []).filter((r): r is ConnectionRecord => !!r && typeof r.id === 'string' && !!validateManifest(r.manifest).manifest && !!r.scope);
      return { version: 1, records, changes: Array.isArray(raw.changes) ? raw.changes.slice(-KEEP_CHANGES) : [] };
    } catch { return { version: 1, records: [], changes: [] }; }
  }

  private save(): void { writeJsonAtomic(this.file, this.state); }

  private record(r: Pick<ConnectionRecord, 'id' | 'manifest'>, change: ConnectionChangeKind, by: string, summary: string): void {
    this.state.changes.push({ at: new Date().toISOString(), by, id: r.id, name: r.manifest.name, change, summary: summary.slice(0, 600) });
    if (this.state.changes.length > KEEP_CHANGES) this.state.changes.splice(0, this.state.changes.length - KEEP_CHANGES);
  }

  list(): ConnectionRecord[] { return this.state.records.map((r) => structuredClone(r)); }
  get(id: string): ConnectionRecord | undefined { const r = this.state.records.find((x) => x.id === id); return r ? structuredClone(r) : undefined; }
  changes(limit = 100): ConnectionChange[] { return this.state.changes.slice(-limit).reverse(); }

  /** Adds a connection from a manifest (validated again here). It starts as `on` says, for everyone unless a scope is given. */
  add(raw: ConnectionManifest, by: string, opts: { on?: boolean; scope?: ConnectionScope; installed?: InstallRecord; summary?: string } = {}): ConnectionRecord {
    const { manifest, problems } = validateManifest(raw);
    if (!manifest) throw coded(`Not added: ${problems.join(' ')}`, 'BAD_REQUEST');
    if (this.state.records.some((r) => r.id === manifest.id)) throw coded(`A connection with the id ${manifest.id} is already known.`, 'CONFLICT');
    const now = new Date().toISOString(), on = opts.on ?? false;
    const r: ConnectionRecord = { id: manifest.id, manifest, on, scope: structuredClone(opts.scope ?? EVERYONE), updatedAt: now, ...(on ? { onSince: now, onBy: by } : {}), ...(opts.installed ? { installed: opts.installed } : {}) };
    this.state.records.push(r);
    this.record(r, opts.installed ? 'installed' : 'added', by, opts.summary ?? `${manifest.name} added, ${on ? scopeWords(r).toLowerCase() : 'off'}.`);
    this.save();
    return structuredClone(r);
  }

  private find(id: string): ConnectionRecord {
    const r = this.state.records.find((x) => x.id === id);
    if (!r) throw coded('There is no such connection.', 'NOT_FOUND');
    return r;
  }

  setOn(id: string, on: boolean, by: string): ConnectionRecord {
    const r = this.find(id);
    if (r.on === on) return structuredClone(r);
    const now = new Date().toISOString();
    r.on = on; r.updatedAt = now;
    if (on) { r.onSince = now; r.onBy = by; }
    this.record(r, on ? 'on' : 'off', by, on ? `${r.manifest.name} turned on, ${scopeWords(r).toLowerCase()}.` : `${r.manifest.name} turned off.`);
    this.save();
    return structuredClone(r);
  }

  setScope(id: string, scope: ConnectionScope, by: string): ConnectionRecord {
    const r = this.find(id);
    r.scope = structuredClone(scope); r.updatedAt = new Date().toISOString();
    this.record(r, 'scope', by, `${r.manifest.name}: ${scopeWords({ on: true, scope }).replace(/^On for/, 'now for')}.`);
    this.save();
    return structuredClone(r);
  }

  /** Records a skill the app installed (4b.2): a new record, on for everyone, or the existing one given the new manifest and
   * install record (a replacement, or a skill that was recorded before the app installed over it), keeping its switch and scope. */
  install(raw: ConnectionManifest, installed: InstallRecord, by: string, summary: string): ConnectionRecord {
    const existing = this.state.records.find((r) => r.id === raw.id);
    if (!existing) return this.add(raw, by, { on: true, installed, summary });
    const { manifest, problems } = validateManifest(raw);
    if (!manifest) throw coded(`Not recorded: ${problems.join(' ')}`, 'BAD_REQUEST');
    existing.manifest = manifest; existing.installed = installed; existing.updatedAt = new Date().toISOString();
    this.record(existing, 'installed', by, summary);
    this.save();
    return structuredClone(existing);
  }

  /** Records a change made elsewhere against a known connection without changing its record: a gateway key issued, rotated
   * or revoked (4b.3). The summary never holds a secret: callers pass ids, scope names and dates only. */
  noteChange(target: string | Pick<ConnectionRecord, 'id' | 'manifest'>, change: ConnectionChangeKind, by: string, summary: string): void {
    this.record(typeof target === 'string' ? this.find(target) : target, change, by, summary);
    this.save();
  }

  /** Forgets a connection, keeping its change in the record (as `change`: removed, or revoked for a gateway key). */
  remove(id: string, by: string, summary?: string, change: ConnectionChangeKind = 'removed'): void {
    const r = this.find(id);
    this.state.records = this.state.records.filter((x) => x.id !== id);
    this.record(r, change, by, summary ?? `${r.manifest.name} removed.`);
    this.save();
  }

  /**
   * The decision: which connections apply to this agent, project and team, as ids. A recorded connection applies when it
   * is on and on for everyone or for one of them. `unrecorded` names connections found on disk that the tool itself loads
   * for every session; one of them with no record here applies, as the tool would have it, and one with a record follows
   * its record.
   */
  for(who: ConnectionWho, unrecorded: readonly string[] = []): string[] {
    const known = new Set(this.state.records.map((r) => r.id));
    return [...this.state.records.filter((r) => connectionApplies(r, who)).map((r) => r.id), ...unrecorded.filter((id) => !known.has(id))];
  }
}
