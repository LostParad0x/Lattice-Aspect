import type { ProjectDatabase } from './database.js';
import { CollabStoreError } from './paths.js';

/**
 * The shared knowledge set as one device holds it (package 3D, an addition to package 1C's store; nothing existing
 * changed): its items, drafts, instruction versions and decision log rows, the entities their sources name, which items
 * and drafts cite what, and the search index over all of it. It is derived from events already projected for this
 * device's person, and the host can rebuild it from the log at any time.
 *
 * The tables are made here with IF NOT EXISTS the first time a writable store is opened with this part (the room's
 * pattern, 3B.md "Departures"), not by a schema migration: they are a cache another build never reads, so an older build
 * can still write the project's log. The index is SQLite FTS5 (`node:sqlite` builds it in; checked on Node 26.12.1); if a
 * runtime lacked FTS5 the part says so (`fts: false`) and search reads the passages with a bounded scan instead. Nothing
 * here makes a network call or reads anything but this project's database.
 *
 * Every row is in one scope; `deleteOutside` takes away every row, passage and citation of a scope this device's person
 * no longer holds, at once, and leaves a bare tombstone (`withdrawn`) for an entity a source named there, so what drew on
 * it is hidden rather than shown as if nothing had happened.
 */

export const KNOWLEDGE_ROW_KINDS = ['item', 'draft', 'instruction', 'decision', 'entity'] as const;
export type KnowledgeRowKind = (typeof KNOWLEDGE_ROW_KINDS)[number];

export interface KnowledgeRow {
  kind: KnowledgeRowKind;
  id: string;
  scope: string;
  /** Order on this device, from 1; never a log sequence. */
  pos: number;
  /** An item's source kind, a draft's or decision's status, an entity's state (`live`, `deleted`, `withdrawn`). */
  tag: string | null;
  /** The record as JSON (the model's shape). */
  body: string;
}

export interface PassageHit { rowid: number; kind: string; id: string; n: number; scope: string; title: string; body: string; score: number; snippet: string }

export const KNOWLEDGE_ROW_BYTES = 512 * 1024;
/** Hits read from the index for one search before the model's own checks (which may drop some). */
export const SEARCH_SCAN = 400;

const SCHEMA = `CREATE TABLE IF NOT EXISTS kn_rows (
    kind TEXT NOT NULL CHECK (kind IN ('item', 'draft', 'instruction', 'decision', 'entity')),
    id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 300),
    scope TEXT NOT NULL,
    pos INTEGER NOT NULL CHECK (pos >= 1),
    tag TEXT,
    body TEXT NOT NULL,
    PRIMARY KEY (kind, id));
  CREATE INDEX IF NOT EXISTS kn_rows_order ON kn_rows (kind, pos);
  CREATE INDEX IF NOT EXISTS kn_rows_tag ON kn_rows (kind, tag, pos);
  CREATE TABLE IF NOT EXISTS kn_cites (src TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (src, kind, id));
  CREATE INDEX IF NOT EXISTS kn_cites_by ON kn_cites (kind, id);
  CREATE TABLE IF NOT EXISTS kn_passages (rowid INTEGER PRIMARY KEY, kind TEXT NOT NULL, id TEXT NOT NULL, n INTEGER NOT NULL, scope TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS kn_passages_of ON kn_passages (kind, id);
  CREATE TABLE IF NOT EXISTS kn_state (key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 300), value TEXT NOT NULL);`;
const FTS = `CREATE VIRTUAL TABLE IF NOT EXISTS kn_fts USING fts5(title, body, content='kn_passages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2')`;

type Raw = { kind: KnowledgeRowKind; id: string; scope: string; pos: number; tag: string | null; body: string };
const rowOf = (r: Raw): KnowledgeRow => ({ ...r, pos: Number(r.pos) });

/**
 * A search query as FTS5 reads it: the words and numbers in it, each quoted (so nothing in it is FTS syntax), all
 * required, the last one also as a prefix. Null when it has no word at all.
 */
export function ftsQuery(text: string): string | null {
  const words = (text.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 16);
  if (!words.length) return null;
  return words.map((w, i) => `"${w}"${i === words.length - 1 ? '*' : ''}`).join(' ');
}

export class KnowledgeRows {
  private readonly database: ProjectDatabase;
  readonly present: boolean;
  /** Whether the index is FTS5 (false: a bounded scan of the passages). */
  readonly fts: boolean;

  constructor(database: ProjectDatabase) {
    this.database = database;
    const has = (name: string) => !!database.db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name);
    if (!database.readOnly && !database.isClosed) {
      database.db.exec(SCHEMA);
      let fts = true;
      try { database.db.exec(FTS); } catch { fts = false; }
      this.present = true;
      this.fts = fts;
    } else {
      this.present = has('kn_rows');
      this.fts = this.present && has('kn_fts');
    }
  }

  private get db() { return this.database.db; }

  transaction<T>(fn: () => T): T {
    return this.database.transaction(fn);
  }

  get(kind: KnowledgeRowKind, id: string): KnowledgeRow | null {
    if (!this.present) return null;
    const r = this.db.prepare('SELECT * FROM kn_rows WHERE kind = ? AND id = ?').get(kind, id) as Raw | undefined;
    return r ? rowOf(r) : null;
  }

  /** Adds a row unless one with its kind and id is there; true when added. */
  insertNew(row: Omit<KnowledgeRow, 'pos'>): boolean {
    this.database.writable();
    this.check(row.body);
    if (this.get(row.kind, row.id)) return false;
    this.db.prepare('INSERT INTO kn_rows (kind, id, scope, pos, tag, body) VALUES (?, ?, ?, ?, ?, ?)').run(row.kind, row.id, row.scope, this.nextPos(), row.tag, row.body);
    return true;
  }

  /** Adds or replaces a row, keeping its position when it was there. */
  put(row: Omit<KnowledgeRow, 'pos'>): void {
    this.database.writable();
    this.check(row.body);
    const had = this.get(row.kind, row.id);
    if (had) this.db.prepare('UPDATE kn_rows SET scope = ?, tag = ?, body = ? WHERE kind = ? AND id = ?').run(row.scope, row.tag, row.body, row.kind, row.id);
    else this.db.prepare('INSERT INTO kn_rows (kind, id, scope, pos, tag, body) VALUES (?, ?, ?, ?, ?, ?)').run(row.kind, row.id, row.scope, this.nextPos(), row.tag, row.body);
  }

  update(kind: KnowledgeRowKind, id: string, patch: { body?: string; tag?: string | null }): boolean {
    this.database.writable();
    const sets: string[] = [], args: Array<string | null> = [];
    if (patch.body !== undefined) { this.check(patch.body); sets.push('body = ?'); args.push(patch.body); }
    if (patch.tag !== undefined) { sets.push('tag = ?'); args.push(patch.tag); }
    if (!sets.length) return !!this.get(kind, id);
    return Number(this.db.prepare(`UPDATE kn_rows SET ${sets.join(', ')} WHERE kind = ? AND id = ?`).run(...args, kind, id).changes) > 0;
  }

  remove(kind: KnowledgeRowKind, id: string): void {
    this.database.writable();
    this.db.prepare('DELETE FROM kn_rows WHERE kind = ? AND id = ?').run(kind, id);
  }

  /** Rows of a kind after a position, oldest first, optionally with one tag. */
  after(kind: KnowledgeRowKind, afterPos: number, limit: number, tag?: string): KnowledgeRow[] {
    if (!this.present) return [];
    const rows = tag === undefined
      ? this.db.prepare('SELECT * FROM kn_rows WHERE kind = ? AND pos > ? ORDER BY pos LIMIT ?').all(kind, afterPos, limit)
      : this.db.prepare('SELECT * FROM kn_rows WHERE kind = ? AND tag = ? AND pos > ? ORDER BY pos LIMIT ?').all(kind, tag, afterPos, limit);
    return (rows as Raw[]).map(rowOf);
  }

  /** Rows of a kind whose id starts with a prefix, newest first (instruction versions of one scope). */
  withPrefix(kind: KnowledgeRowKind, prefix: string, limit: number): KnowledgeRow[] {
    if (!this.present) return [];
    return (this.db.prepare('SELECT * FROM kn_rows WHERE kind = ? AND substr(id, 1, ?) = ? ORDER BY pos DESC LIMIT ?').all(kind, prefix.length, prefix, limit) as Raw[]).map(rowOf);
  }

  /**
   * Takes away everything of the scopes not in `held`: rows, passages and citations go; an entity a source named there
   * stays only as a tombstone that hides what drew on it. Returns how many rows went or were hidden.
   */
  deleteOutside(held: readonly string[]): number {
    if (!this.present) return 0;
    this.database.writable();
    const marks = held.map(() => '?').join(', ');
    const outside = held.length ? `scope NOT IN (${marks})` : '1 = 1';
    for (const p of this.db.prepare(`SELECT rowid, title, body FROM kn_passages WHERE ${outside}`).all(...held) as Array<{ rowid: number; title: string; body: string }>) this.ftsDelete(p);
    this.db.prepare(`DELETE FROM kn_passages WHERE ${outside}`).run(...held);
    this.db.prepare(`DELETE FROM kn_cites WHERE (kind, id) IN (SELECT kind, id FROM kn_rows WHERE kind != 'entity' AND ${outside})`).run(...held);
    const gone = Number(this.db.prepare(`DELETE FROM kn_rows WHERE kind != 'entity' AND ${outside}`).run(...held).changes);
    const hidden = Number(this.db.prepare(`UPDATE kn_rows SET tag = 'withdrawn', body = '{}' WHERE kind = 'entity' AND ${outside}`).run(...held).changes);
    return gone + hidden;
  }

  // ---------------------------------------------------------------- the index

  /** Replaces a record's passages in the index (none: it leaves the index). */
  setPassages(kind: string, id: string, scope: string, title: string, pieces: readonly string[]): void {
    this.database.writable();
    this.dropPassages(kind, id);
    const insert = this.db.prepare('INSERT INTO kn_passages (kind, id, n, scope, title, body) VALUES (?, ?, ?, ?, ?, ?)');
    pieces.forEach((body, n) => {
      const r = insert.run(kind, id, n, scope, title, body);
      if (this.fts) this.db.prepare('INSERT INTO kn_fts (rowid, title, body) VALUES (?, ?, ?)').run(Number(r.lastInsertRowid), title, body);
    });
  }

  dropPassages(kind: string, id: string): void {
    if (!this.present) return;
    this.database.writable();
    for (const p of this.db.prepare('SELECT rowid, title, body FROM kn_passages WHERE kind = ? AND id = ?').all(kind, id) as Array<{ rowid: number; title: string; body: string }>) this.ftsDelete(p);
    this.db.prepare('DELETE FROM kn_passages WHERE kind = ? AND id = ?').run(kind, id);
  }

  private ftsDelete(p: { rowid: number; title: string; body: string }): void {
    // an external-content index forgets a row by being told its old values
    if (this.fts) this.db.prepare("INSERT INTO kn_fts (kn_fts, rowid, title, body) VALUES ('delete', ?, ?, ?)").run(p.rowid, p.title, p.body);
  }

  /** The best passages for a query, most relevant first (score: higher is better), at most `limit`. */
  search(text: string, limit = SEARCH_SCAN): PassageHit[] {
    if (!this.present) return [];
    const query = ftsQuery(text);
    if (!query) return [];
    if (this.fts) {
      const rows = this.db.prepare(`SELECT p.rowid AS rowid, p.kind AS kind, p.id AS id, p.n AS n, p.scope AS scope, p.title AS title, p.body AS body,
          bm25(kn_fts, 4.0, 1.0) AS score, snippet(kn_fts, 1, '[', ']', '…', 32) AS snippet
        FROM kn_fts JOIN kn_passages p ON p.rowid = kn_fts.rowid WHERE kn_fts MATCH ? ORDER BY score LIMIT ?`).all(query, limit) as unknown as PassageHit[];
      return rows.map((r) => ({ ...r, rowid: Number(r.rowid), n: Number(r.n), score: Math.round(-Number(r.score) * 1e6) / 1e6 }));
    }
    // without FTS5: every word must appear, newest passages first, a bounded scan
    const words = (text.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 16).map((w) => w.toLowerCase());
    const out: PassageHit[] = [];
    for (const r of this.db.prepare('SELECT rowid, kind, id, n, scope, title, body FROM kn_passages ORDER BY rowid DESC LIMIT 20000').all() as Array<Omit<PassageHit, 'score' | 'snippet'>>) {
      const hay = `${r.title}\n${r.body}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      const at = Math.max(0, r.body.toLowerCase().indexOf(words[0]!) - 80);
      out.push({ ...r, rowid: Number(r.rowid), n: Number(r.n), score: words.length, snippet: r.body.slice(at, at + 300) });
      if (out.length >= limit) break;
    }
    return out;
  }

  passageCount(): number {
    if (!this.present) return 0;
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM kn_passages').get() as { n: number }).n);
  }

  // ---------------------------------------------------------------- citations

  /** Replaces what a record cites (source keys such as `decision:<id>`). */
  setCites(kind: string, id: string, sources: readonly string[]): void {
    this.database.writable();
    this.db.prepare('DELETE FROM kn_cites WHERE kind = ? AND id = ?').run(kind, id);
    const insert = this.db.prepare('INSERT OR IGNORE INTO kn_cites (src, kind, id) VALUES (?, ?, ?)');
    for (const src of sources) insert.run(src, kind, id);
  }

  citedBy(src: string, limit: number): Array<{ kind: string; id: string }> {
    if (!this.present) return [];
    return this.db.prepare('SELECT kind, id FROM kn_cites WHERE src = ? ORDER BY kind, id LIMIT ?').all(src, limit) as Array<{ kind: string; id: string }>;
  }

  // ---------------------------------------------------------------- small state

  count(kind: KnowledgeRowKind): number {
    if (!this.present) return 0;
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM kn_rows WHERE kind = ?').get(kind) as { n: number }).n);
  }

  state(key: string): string | null {
    if (!this.present) return null;
    return (this.db.prepare('SELECT value FROM kn_state WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  setState(key: string, value: string | null): void {
    this.database.writable();
    if (value === null) this.db.prepare('DELETE FROM kn_state WHERE key = ?').run(key);
    else {
      this.check(value);
      this.db.prepare('INSERT INTO kn_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
    }
  }

  private nextPos(): number {
    const pos = Number(this.state('pos') ?? '0') + 1;
    this.setState('pos', String(pos));
    return pos;
  }

  private check(text: string): void {
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > KNOWLEDGE_ROW_BYTES) throw new CollabStoreError('too-large', 'A knowledge record is larger than a device keeps, so it was not saved.');
  }
}
