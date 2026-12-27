import fs from 'node:fs';
import path from 'node:path';
import type { EventRecord, ExportBundleV2, Preferences, WorkspaceState } from '../shared/types.js';
import { newId, nowIso } from './lib/ids.js';
import { renameWithRetry, writeFileDurable } from './lib/durable-write.js';

/**
 * Version 2 (2026-10-02, the owner’s redesign) keeps projects, the sessions Agentic OS started, memory proposals and
 * project summaries. Version 1 also held tasks, context items, checkpoints and continuation packets; the migration
 * drops them, and loading a version 1 file first copies it to workspace.json.v1.bak. The old checkpoints/ and
 * handoffs/ folders are left on disk untouched and are no longer read.
 */
export const CURRENT_SCHEMA_VERSION = 2;

export function defaultPreferences(): Preferences {
  return { reducedMotion: 'system' };
}

export function emptyWorkspace(): WorkspaceState {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    seeded: [],
    projects: [],
    sessions: [],
    memoryProposals: [],
    summaries: [],
    preferences: defaultPreferences(),
    updatedAt: nowIso(),
  };
}

/**
 * Atomic JSON write: temp file in the same directory, flushed to disk, then renamed over the target. Since 2026-11-20 it
 * is the durable write (lib/durable-write.ts): a rename an indexer or antivirus refuses for a moment is tried again, a
 * failure leaves no temp file behind, and a crash cannot leave an empty file. `backup` keeps `<file>.bak` (workspace.json).
 */
export function writeJsonAtomic(file: string, value: unknown, opts: { backup?: boolean } = {}): void {
  writeFileDurable(file, JSON.stringify(value, null, 2), { backup: opts.backup });
}

type Migration = (state: any) => any;

const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** Migrations run in order from the stored schemaVersion up to CURRENT_SCHEMA_VERSION. */
const MIGRATIONS: Record<number, Migration> = {
  // 0 -> 1: initial. Fill missing collections.
  0: (s) => ({ ...s, schemaVersion: 1 }),
  // 1 -> 2: the redesign. Tasks, workstreams, context items, verifications, graph annotations and the sample
  // project go; projects, the sessions Agentic OS started and memory proposals stay.
  1: (s) => {
    const prefs = s.preferences ?? {};
    return {
      schemaVersion: 2,
      seeded: list(s.seeded).filter((k) => typeof k === 'string' && !k.startsWith('graph:') && !k.startsWith('sample')),
      projects: list(s.projects)
        .filter((p) => p && !p.sample)
        .map(({ sample: _sample, ...p }) => p),
      sessions: list(s.sessions)
        .filter((r) => r && r.source !== 'sample')
        .map(({ taskIds: _taskIds, ...r }) => r),
      memoryProposals: list(s.memoryProposals).map((m) => ({ ...m, source: { origin: m.source?.origin ?? 'user', name: m.source?.name ?? 'user' } })),
      summaries: [],
      // the saved view (mode) is left out since the previous interface went (2026-11-10)
      preferences: { selectedProjectId: prefs.selectedProjectId, reducedMotion: prefs.panels?.reducedMotion ?? prefs.reducedMotion ?? 'system' },
      updatedAt: s.updatedAt ?? nowIso(),
    };
  },
};

export function migrateWorkspace(raw: any): WorkspaceState {
  let state = raw && typeof raw === 'object' ? raw : {};
  let v = typeof state.schemaVersion === 'number' ? state.schemaVersion : 0;
  while (v < CURRENT_SCHEMA_VERSION) {
    const m = MIGRATIONS[v];
    if (!m) throw new Error(`No migration from schema ${v}`);
    state = m(state);
    v = state.schemaVersion;
  }
  if (v > CURRENT_SCHEMA_VERSION) throw new Error(`Workspace schema ${v} is newer than this app supports (${CURRENT_SCHEMA_VERSION})`);
  const base = emptyWorkspace();
  // Ensure every collection exists even if a migration left one out.
  for (const key of Object.keys(base) as Array<keyof WorkspaceState>) {
    if (state[key] === undefined) (state as any)[key] = (base as any)[key];
  }
  state.preferences = { ...base.preferences, ...(state.preferences ?? {}) };
  // the previous interface's saved view (removed 2026-11-10): an older file still has it, read and dropped
  delete (state.preferences as { mode?: unknown }).mode;
  return state as WorkspaceState;
}

export class Store {
  readonly dataDir: string;
  readonly workspaceFile: string;
  readonly eventsFile: string;
  state: WorkspaceState;
  /** What loading found and did, in plain words: a damaged workspace.json set aside and its backup loaded. The health
   * route lists it among its warnings (Integrations shows them), as the outbox's and the canvas's recovery notes are shown. */
  readonly recovery: string[] = [];

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.workspaceFile = path.join(dataDir, 'workspace.json');
    this.eventsFile = path.join(dataDir, 'events.jsonl');
    fs.mkdirSync(dataDir, { recursive: true });
    this.state = this.load();
  }

  /**
   * workspace.json holds the owner's projects, so it is never replaced by an empty one in silence (2026-11-20). A file
   * that will not parse, is not an object or does not migrate is set aside as `.unreadable-<time>` (renamed, never
   * deleted) and the backup written before the last save is loaded; with no good backup the service does not start, and
   * says which file, where the damaged copy is and what to do. A file from a newer build still refuses to start and is
   * left exactly as it is (docs/UPGRADE-ROLLBACK.md).
   */
  private load(): WorkspaceState {
    const file = this.workspaceFile, backup = `${file}.bak`;
    if (!fs.existsSync(file)) {
      // Missing after an earlier start set it aside: the backup, or the same refusal again, never a fresh empty workspace.
      const earlier = fs.readdirSync(this.dataDir).filter((n) => n.startsWith('workspace.json.unreadable-')).sort();
      const fromBackup = fs.existsSync(backup) ? this.readUsable(backup) : undefined;
      if (fromBackup && 'state' in fromBackup) return this.restored(fromBackup.state, 'workspace.json was missing');
      if (fromBackup && 'newer' in fromBackup) throw fromBackup.newer;
      if (earlier.length || fromBackup) throw new Error(this.refusal('is missing', earlier.length ? path.join(this.dataDir, earlier.at(-1)!) : backup));
      const s = emptyWorkspace();
      writeJsonAtomic(file, s, { backup: true });
      return s;
    }
    const got = this.readUsable(file);
    if ('newer' in got) throw got.newer;
    if ('state' in got) {
      if (got.raw.schemaVersion !== got.state.schemaVersion) {
        // Keep a backup of the pre-migration file for recoverability.
        fs.copyFileSync(file, `${file}.v${got.raw.schemaVersion ?? 0}.bak`);
        writeJsonAtomic(file, got.state, { backup: true });
      }
      return got.state;
    }
    const keptAs = `${file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    // renamed, never deleted; a rename Windows keeps refusing becomes a copy, so the evidence stays either way
    try { renameWithRetry(file, keptAs); } catch { fs.copyFileSync(file, keptAs, fs.constants.COPYFILE_EXCL); }
    const fromBackup = fs.existsSync(backup) ? this.readUsable(backup) : undefined;
    if (fromBackup && 'state' in fromBackup) return this.restored(fromBackup.state, `workspace.json could not be used (${got.error}); it was kept as ${path.basename(keptAs)}`);
    throw new Error(this.refusal(`could not be used (${got.error})`, keptAs));
  }

  /** A workspace file read and migrated, or why not. A newer build's file is its own answer: the start is refused. */
  private readUsable(file: string): { state: WorkspaceState; raw: any } | { error: string } | { newer: Error } {
    let raw: any;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { return { error: (err as Error).message }; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'it does not hold a workspace' };
    if (typeof raw.schemaVersion === 'number' && raw.schemaVersion > CURRENT_SCHEMA_VERSION) return { newer: new Error(`Workspace schema ${raw.schemaVersion} is newer than this app supports (${CURRENT_SCHEMA_VERSION})`) };
    try { return { state: migrateWorkspace(structuredClone(raw)), raw }; } catch (err) { return { error: (err as Error).message }; }
  }

  private restored(state: WorkspaceState, what: string): WorkspaceState {
    const note = `${what}, so the copy saved before the last change (workspace.json.bak) was loaded; changes made after it are not in it.`;
    this.recovery.push(note);
    console.warn(`[agentic-os] ${note}`);
    writeJsonAtomic(this.workspaceFile, state, { backup: true });
    return state;
  }

  private refusal(what: string, keptAs: string): string {
    return `Lattice Aspect did not start because ${this.workspaceFile} ${what} and there is no usable backup beside it (the damaged copy is kept as ${keptAs}): put a good copy of workspace.json back from a snapshot in the backups folder, or move the damaged copies (workspace.json.unreadable-* and workspace.json.bak) out of the data folder to start with no projects.`;
  }

  save(state: WorkspaceState = this.state): void {
    const updatedAt = nowIso();
    const candidate: WorkspaceState = { ...state, updatedAt };
    writeJsonAtomic(this.workspaceFile, candidate, { backup: true });
    state.updatedAt = updatedAt;
  }

  /** Mutate a candidate copy of state, persist durably via save(), and publish into live state only after write succeeds. */
  mutate<T>(fn: (s: WorkspaceState) => T): T {
    const candidate = structuredClone(this.state);
    const out = fn(candidate);
    this.save(candidate);
    Object.assign(this.state, candidate);
    return out;
  }

  // ---- events (append-only history) ----
  appendEvent(ev: Omit<EventRecord, 'id' | 'at'> & Partial<Pick<EventRecord, 'id' | 'at'>>): EventRecord {
    const full: EventRecord = { id: ev.id ?? newId('ev'), at: ev.at ?? nowIso(), ...ev } as EventRecord;
    fs.appendFileSync(this.eventsFile, JSON.stringify(full) + '\n', 'utf8');
    return full;
  }

  /**
   * Events, oldest first, filtered, the newest `limit` of them. Pages and the overview poll this, so it reads only the
   * end of the log (16 MB by default, many weeks of events); the log itself is never cut. An export reads all of it.
   */
  readEvents(filter?: { projectId?: string; entityType?: string; since?: string; limit?: number; maxBytes?: number }): EventRecord[] {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.eventsFile);
    } catch {
      return [];
    }
    const maxBytes = filter?.maxBytes ?? 16 * 1024 * 1024;
    let text: string;
    if (st.size <= maxBytes) text = fs.readFileSync(this.eventsFile, 'utf8');
    else {
      const buf = Buffer.alloc(maxBytes);
      const fd = fs.openSync(this.eventsFile, 'r');
      try {
        fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
      } finally {
        fs.closeSync(fd);
      }
      text = buf.toString('utf8');
      text = text.slice(text.indexOf('\n') + 1); // the first line is cut by the window
    }
    const lines = text.split('\n').filter(Boolean);
    const out: EventRecord[] = [];
    for (const line of lines) {
      try {
        const ev = JSON.parse(line) as EventRecord;
        if (filter?.projectId && ev.projectId !== filter.projectId) continue;
        if (filter?.entityType && ev.entityType !== filter.entityType) continue;
        if (filter?.since && ev.at < filter.since) continue;
        out.push(ev);
      } catch {
        // skip corrupt line; history is append-only and a torn write must not break reads
      }
    }
    const limit = filter?.limit ?? 500;
    return out.slice(-limit);
  }

  /**
   * Which of these event ids are already in the log, looking only at its end (bounded). The outbox uses it on start to
   * write an event a crash kept from being written, exactly once (orchestration/service.ts, reconcileEvents).
   */
  eventIdsPresent(ids: string[], maxBytes = 4 * 1024 * 1024): Set<string> {
    const found = new Set<string>();
    if (!ids.length) return found;
    let st: fs.Stats;
    try {
      st = fs.statSync(this.eventsFile);
    } catch {
      return found;
    }
    const start = Math.max(0, st.size - maxBytes);
    const buf = Buffer.alloc(st.size - start);
    const fd = fs.openSync(this.eventsFile, 'r');
    try {
      fs.readSync(fd, buf, 0, buf.length, start);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.toString('utf8');
    for (const id of ids) if (text.includes(`"id":"${id}"`)) found.add(id);
    return found;
  }

  // ---- export / import ----
  exportBundle(): ExportBundleV2 {
    return {
      schema: 'agentic-os.export',
      schemaVersion: 2,
      exportedAt: nowIso(),
      workspace: this.state,
      events: this.readEvents({ limit: Number.MAX_SAFE_INTEGER, maxBytes: Number.MAX_SAFE_INTEGER }),
    };
  }

  /**
   * Replace the operational state with a bundle. A backup of the current data is written first. Version 1 bundles
   * are migrated like a version 1 workspace file: their tasks, checkpoints and packets are dropped.
   */
  importBundle(bundle: { workspace: unknown; events: unknown[] }): { backupDir: string } {
    const backupDir = path.join(this.dataDir, 'backups', `pre-import-${Date.now()}`);
    fs.mkdirSync(backupDir, { recursive: true });
    for (const f of ['workspace.json', 'events.jsonl']) {
      const src = path.join(this.dataDir, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backupDir, f));
    }
    this.state = migrateWorkspace(structuredClone(bundle.workspace));
    this.save();
    fs.writeFileSync(this.eventsFile, bundle.events.map((e) => JSON.stringify(e)).join('\n') + (bundle.events.length ? '\n' : ''), 'utf8');
    return { backupDir };
  }
}
