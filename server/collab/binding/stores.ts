import type { SyncSnapshot } from '../../../shared/collab/sync.js';
import type { HostMeta, HostMetaStore } from '../session/host.js';
import type { CopyItem, OutboxEntry, ReplicaLoaded, ReplicaMeta, ReplicaStore } from '../session/replica.js';
import type { ProjectStore } from '../store/project-store.js';
import type { ReplicaCommandState } from '../store/replica-rows.js';

/**
 * What the engine binding keeps for a shared project (Shared projects package 2D), through package 1C's store API: a
 * replica's copy, cursor and commands on `ProjectStore.replica` (`ReplicaRows`, added in the fix pass), and the binding's
 * own small documents on `ProjectStore.keyValue`. Every write is one transaction of the store, which refuses writes to a
 * store a newer build wrote. The binding writes no table itself.
 */

const DOC = { project: 'binding.project', hostMeta: 'binding.host-meta', creating: 'binding.creating', hostCommands: 'binding.host-commands' } as const;

/** What the binding records about a project in the project's own database. */
export interface BindingProjectRecord {
  v: 1;
  projectId: string;
  role: 'host' | 'replica';
  /** The device this engine held the project as: a project is reopened only by the same device. */
  deviceId: string;
  label: string | null;
  addedAt: number;
  /** How a replica joined: by invitation, or (another device of a member) from the project and its host. */
  via?: 'invitation' | 'project';
}

function parse<T>(text: string | null | undefined): T | null {
  if (text === null || text === undefined) return null;
  try { return JSON.parse(text) as T; } catch { return null; }
}

export function readProjectRecord(store: ProjectStore): BindingProjectRecord | null {
  const r = parse<BindingProjectRecord>(store.keyValue.get(DOC.project));
  return r && r.v === 1 && r.projectId === store.projectId && (r.role === 'host' || r.role === 'replica') && typeof r.deviceId === 'string' ? r : null;
}

export function writeProjectRecord(store: ProjectStore, record: BindingProjectRecord): void {
  store.keyValue.set(DOC.project, JSON.stringify(record));
}

/** A creation in progress (review item 7): written first, removed last, so a crash between is completed or undone at start. */
export function markCreating(store: ProjectStore, at: number): void { store.keyValue.set(DOC.creating, JSON.stringify({ at })); }
export function clearCreating(store: ProjectStore): void { store.keyValue.delete(DOC.creating); }
export function isCreating(store: ProjectStore): boolean { return store.keyValue.get(DOC.creating) !== null; }

/**
 * A command the host submitted for its own person (second fix pass, item 4): which of the log's commands are this
 * device's, in order, with the outcome the log gave at once (a host's own command is settled when it is submitted). The
 * log stays the truth: project.commands reads each outcome from it by the command's key, and this list says which keys
 * to read and in what order. `id` is the command id (the key is `<deviceId>/<id>`).
 */
export interface HostCommandRow { seq: number; id: string; type: string; durability: 'accepted' | 'rejected'; code: string | null; createdAt: number }

const ROW_ID = /^[A-Za-z0-9_-]{8,80}$/, ROW_TYPE = /^[A-Za-z0-9_.:-]{1,160}$/, ROW_CODE = /^[a-z0-9-]{1,48}$/;

export function readHostCommands(store: ProjectStore): HostCommandRow[] {
  const raw = parse<unknown[]>(store.keyValue.get(DOC.hostCommands));
  if (!Array.isArray(raw)) return [];
  const out: HostCommandRow[] = [];
  for (const r of raw) {
    if (!Array.isArray(r) || r.length !== 6) continue;
    const [seq, id, type, durability, code, createdAt] = r as unknown[];
    if (!Number.isSafeInteger(seq) || typeof id !== 'string' || !ROW_ID.test(id) || typeof type !== 'string' || !ROW_TYPE.test(type)) continue;
    if ((durability !== 'accepted' && durability !== 'rejected') || (code !== null && (typeof code !== 'string' || !ROW_CODE.test(code))) || !Number.isSafeInteger(createdAt)) continue;
    out.push({ seq: seq as number, id, type, durability, code: code as string | null, createdAt: createdAt as number });
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** Written whole, as compact rows; the caller bounds how many it keeps. One transaction of the store. */
export function writeHostCommands(store: ProjectStore, rows: readonly HostCommandRow[]): void {
  store.keyValue.set(DOC.hostCommands, JSON.stringify(rows.map((r) => [r.seq, r.id, r.type, r.durability, r.code, r.createdAt])));
}

/** A host's generation schedule and the devices that introduced themselves (2C's `HostMeta`), so a restart keeps both. */
export class SqliteHostMetaStore implements HostMetaStore {
  private readonly store: ProjectStore;
  constructor(store: ProjectStore) { this.store = store; }
  load(): HostMeta | null {
    const m = parse<HostMeta>(this.store.keyValue.get(DOC.hostMeta));
    return m && Number.isSafeInteger(m.lastAdvanceAt) && typeof m.publicSinceAdvance === 'boolean' ? m : null;
  }
  save(meta: HostMeta): void {
    this.store.keyValue.set(DOC.hostMeta, JSON.stringify(meta));
  }
}

const commandState = (d: OutboxEntry['durability']): ReplicaCommandState =>
  d === 'sent' ? 'sent' : d === 'accepted' ? 'accepted' : d === 'rejected' || d === 'reconcile' ? 'rejected' : 'pending';

/** 2C's `ReplicaStore` on 1C's `ReplicaRows`: each call is one transaction. The cursor is its own row, beside the meta. */
export class SqliteReplicaStore implements ReplicaStore {
  private readonly store: ProjectStore;
  constructor(store: ProjectStore) { this.store = store; }

  load(): ReplicaLoaded {
    const rows = this.store.replica.load();
    const meta = parse<ReplicaMeta>(rows.meta);
    if (meta) meta.cursor = rows.cursor;
    const carried = parse<CopyItem[]>(rows.carried);
    return {
      meta, snapshot: parse<SyncSnapshot>(rows.snapshot),
      items: rows.items.map((t) => parse<CopyItem>(t)).filter((i): i is CopyItem => i !== null),
      carried: Array.isArray(carried) ? carried : [],
      outbox: rows.commands.map((t) => parse<OutboxEntry>(t)).filter((e): e is OutboxEntry => e !== null && typeof e.key === 'string').sort((a, b) => a.seq - b.seq),
    };
  }

  saveMeta(meta: ReplicaMeta): void {
    this.store.replica.saveMeta(JSON.stringify({ ...meta, cursor: null }), meta.cursor);
  }

  replaceCopy(snapshot: SyncSnapshot, cursor: string, carried: CopyItem[] = []): void {
    this.store.replica.replaceCopy({ snapshot: JSON.stringify(snapshot), carried: JSON.stringify(carried), cursor });
  }

  appendItems(items: CopyItem[], cursor: string): void {
    this.store.replica.appendItems(items.map((i) => JSON.stringify(i)), cursor);
  }

  putCommand(entry: OutboxEntry): void {
    this.store.replica.putCommand({ key: entry.key, kind: entry.type, state: commandState(entry.durability), attempts: entry.attempts, detail: entry.reason?.code ?? null, createdAt: entry.createdAt, body: JSON.stringify(entry) });
  }

  deleteCommand(key: string): void { this.store.replica.deleteCommand(key); }

  /**
   * Whether the host accepted this device (review item 5): for an invitation, its redeem was accepted (the session then
   * records itself joined); for another device of a member, the host sent it a permitted snapshot. A device that only
   * asked is not accepted, whatever the session assumed when it was made.
   */
  accepted(via: 'invitation' | 'project'): boolean {
    if (via === 'project') return this.store.replica.hasSnapshot();
    return parse<ReplicaMeta>(this.store.replica.meta())?.joined === true;
  }

  /** Forgets an attempt that was never accepted, so another can start afresh; false (and nothing changed) for one that was. */
  resetUnaccepted(via: 'invitation' | 'project'): boolean {
    if (this.accepted(via)) return false;
    this.store.replica.clear();
    return true;
  }
}
