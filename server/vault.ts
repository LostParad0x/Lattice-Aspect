import fs from 'node:fs';
import path from 'node:path';
import { parseFrontMatter } from './lib/front-matter.js';
import { resolveUnderRoot, toRelative, walkFiles } from './lib/paths.js';
import { sha256Buffer, sha256File, sha256Text } from './lib/hash.js';
import { buildMarkdownLinksGraph, type MarkdownLinksOptions } from './graph/markdown-links.js';
import type { GraphBundle } from '../shared/types.js';
import { VaultHistory, type VaultHistoryLimits, type VaultVersion } from './vault/history.js';
import { VaultWriter, type RecoveryReport, type RestoreItem, type VaultWriteRefused, type VaultWriteRequest, type VaultWriteResult, type WriterFaults } from './vault/write.js';
import { DEFAULT_VAULT_LAYOUT, type LayoutPart, type VaultLayout } from './vault/layout.js';
import type { VaultAccessCheck, VaultOp, VaultWho } from './vault/types.js';

/**
 * The one vault service (upgrade plan 2.0 and 2.1, 2026-11-10). The vault is the source of truth for shared knowledge
 * (decisions, project context, history, durable notes) and every screen, and later every agent, reads it through this
 * module: search, a note, a folder, and the shaped reads the layout drives (a project's context, the decisions, the
 * timeline, the essentials). Every write goes through the one door in vault/write.ts, which keeps the previous version
 * in the app's own history store first. Operational state (sessions, permissions, queues, who read and wrote what)
 * stays with the app, never in the vault.
 *
 * Every read and write function takes `who` first: an opaque principal, passed to the trust model's check (none is set
 * by this package) and recorded with each version a write keeps. Reads are cached by path, modified time and size,
 * bounded in entries and characters; nothing polls the vault.
 */

export interface VaultNoteSummary {
  path: string; // vault-relative, forward slashes
  title: string;
  folder: string;
  type?: string;
  status?: string;
  updated?: string;
  mtime: string;
  size: number;
}

export interface VaultNote extends VaultNoteSummary {
  frontmatter: Record<string, unknown>;
  body: string;
  raw: string;
  sha256: string;
  headings: Array<{ level: number; text: string; line: number }>;
}

/** Where a read came from: the vault, the folder it looked in and the notes it used. */
export interface VaultSource {
  vault: string;
  folder?: string;
  paths: string[];
}

/** What every read of a note adds: the bytes' hash (the base a write names), where it came from and when it was read. */
export interface VaultReadMeta {
  hash: string;
  source: VaultSource;
  readAt: string;
  /** A bounded read that stopped before the end of a note larger than the bound. */
  truncated?: boolean;
}
export type VaultNoteRead = VaultNote & VaultReadMeta;

export interface VaultSearchHit {
  path: string;
  title: string;
  snippet: string;
  line: number;
}
export interface VaultSearchResult {
  results: VaultSearchHit[];
  /** The limit was reached before every note was looked at. */
  truncated: boolean;
  source: VaultSource;
  readAt: string;
}

export interface VaultListEntry {
  name: string;
  path: string;
  kind: 'note' | 'folder' | 'file';
  size?: number;
  mtime?: string;
}
export interface VaultListing {
  path: string;
  entries: VaultListEntry[];
  truncated: boolean;
  source: VaultSource;
  readAt: string;
}

/** A shaped read: its data with where it came from, or plainly why there is none (never an empty answer that says nothing). */
export type VaultShaped<T> =
  | { status: 'ok'; what: LayoutPart; folder?: string; data: T; source: VaultSource; readAt: string }
  | VaultShapedMiss;
export interface VaultShapedMiss {
  /** unavailable: no vault; not-configured: the layout names no such folder; missing: it names one the vault lacks; not-found: no such project. */
  status: 'unavailable' | 'not-configured' | 'missing' | 'not-found';
  what: LayoutPart;
  folder?: string;
  message: string;
  readAt: string;
}

export interface ProjectContext {
  project: string;
  note: VaultNoteRead;
  /** Notes in the project's own sub-folder, its deeper context. */
  deep: VaultNoteSummary[];
  /** Decision notes named after the project, in its sub-folder of the decisions folder, or saying `project:` it. */
  decisions: VaultNoteRead[];
  decisionsStatus: 'ok' | VaultShapedMiss['status'];
  decisionsMessage?: string;
  /** Decision notes that matched but could not be read (too large, gone). */
  skipped: string[];
}
export interface TimelineData {
  /** Newest first (dated names sort by date). */
  notes: VaultNoteSummary[];
  latest?: VaultNoteRead;
}
export interface EssentialNote {
  path: string;
  note?: VaultNoteRead;
  missing?: boolean;
}

export const MAX_NOTE_BYTES = 4 * 1024 * 1024;
const CACHE_CHARS = 32 * 1024 * 1024;
const CACHE_ENTRIES = 5000;
const HEAD_BYTES = 16_000;
const LIST_ENTRIES = 2000;
const MAX_DECISIONS = 20;
const CASELESS = process.platform === 'win32' || process.platform === 'darwin';
const same = (a: string, b: string) => (CASELESS ? a.toLowerCase() === b.toLowerCase() : a === b);
const NOTE_RE = /\.(md|markdown)$/i;

export interface VaultServiceOptions {
  /** The app-owned history store (lib/user-paths.ts `vaultHistory`). Without one, nothing can be written to the vault. */
  historyDir?: string | null;
  history?: Partial<VaultHistoryLimits>;
  /** Where things are (vault/layout.ts); the default is today's folder names. */
  layout?: VaultLayout;
  /** The trust model's attachment point (vault/types.ts); never set by this package. */
  check?: VaultAccessCheck;
  /** Tests only. */
  faults?: WriterFaults;
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  text?: string;
  hash?: string;
  head?: Record<string, unknown>;
}

/** The first `max` bytes of a file as text, stepping back over a character the cut would split. */
function readHead(abs: string, max: number): string {
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(max);
    const n = fs.readSync(fd, buf, 0, max, 0);
    let end = n, i = n - 1;
    while (i >= 0 && n - i < 4 && (buf[i]! & 0xc0) === 0x80) i--;
    if (i >= 0 && buf[i]! >= 0xc0) {
      const need = buf[i]! >= 0xf0 ? 4 : buf[i]! >= 0xe0 ? 3 : 2;
      if (n - i < need) end = i;
    }
    return buf.subarray(0, end).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const summaryOf = (rel: string, st: fs.Stats, fm: Record<string, unknown>): VaultNoteSummary => ({
  path: rel,
  title: path.basename(rel, '.md'),
  folder: rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '',
  type: typeof fm.type === 'string' ? fm.type : undefined,
  status: typeof fm.status === 'string' ? fm.status : undefined,
  updated: fm.updated !== undefined ? String(fm.updated) : undefined,
  mtime: st.mtime.toISOString(),
  size: st.size,
});

export class VaultService {
  readonly layout: VaultLayout;
  private writerCache?: VaultWriter;
  private readonly cache = new Map<string, CacheEntry>();
  /** Told the vault-relative path of each note the one write, a restore or a recovery touched (vault/direct-writes.ts). */
  private readonly listeners = new Set<(rel: string) => void>();
  private cachedChars = 0;

  constructor(
    readonly root: string | null,
    private readonly opts: VaultServiceOptions = {},
  ) {
    const l = opts.layout ?? DEFAULT_VAULT_LAYOUT;
    this.layout = { projects: l.projects, decisions: l.decisions, timeline: l.timeline, essentials: [...l.essentials] };
  }

  get available(): boolean {
    return !!this.root && fs.existsSync(this.root);
  }

  private requireRoot(): string {
    if (!this.available) throw new Error('Vault is not available (path not configured or not found on this machine).');
    return this.root!;
  }

  private access(who: VaultWho, op: VaultOp, target: string): void {
    this.opts.check?.(who, op, target);
  }

  private source(paths: string[], folder?: string): VaultSource {
    return { vault: this.root ?? '', ...(folder !== undefined ? { folder } : {}), paths };
  }

  // ------------------------------------------------------------------ the read cache (by path, modified time and size)

  private key(abs: string): string {
    return CASELESS ? abs.toLowerCase() : abs;
  }

  private entry(abs: string, st: fs.Stats): CacheEntry {
    const k = this.key(abs);
    let e = this.cache.get(k);
    if (e && (e.mtimeMs !== st.mtimeMs || e.size !== st.size)) {
      this.forget(k);
      e = undefined;
    }
    if (e) this.cache.delete(k); // re-inserted below: the most recently used is last
    else e = { mtimeMs: st.mtimeMs, size: st.size };
    this.cache.set(k, e);
    this.trim();
    return e;
  }

  private forget(k: string): void {
    const e = this.cache.get(k);
    if (e?.text) this.cachedChars -= e.text.length;
    this.cache.delete(k);
  }

  private trim(): void {
    while (this.cache.size > CACHE_ENTRIES || this.cachedChars > CACHE_CHARS) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
  }

  /** A note's whole text and the hash of its bytes, from the cache while the file is unchanged. */
  private text(abs: string, st: fs.Stats): { text: string; hash: string } {
    const e = this.entry(abs, st);
    if (e.text === undefined || e.hash === undefined) {
      const buf = fs.readFileSync(abs);
      e.text = buf.toString('utf8');
      e.hash = sha256Buffer(buf);
      this.cachedChars += e.text.length;
      this.trim();
    }
    return { text: e.text, hash: e.hash };
  }

  /** A note's frontmatter from its first few thousand characters (the whole text is read only when it is needed). */
  private head(abs: string, st: fs.Stats): Record<string, unknown> {
    const e = this.entry(abs, st);
    if (e.head) return e.head;
    const head = (e.text !== undefined ? e.text : readHead(abs, Math.min(HEAD_BYTES, st.size))).slice(0, 4000).replace(/^\uFEFF/, '');
    e.head = head.startsWith('---') ? (parseFrontMatter(head)?.data ?? {}) : {};
    return e.head;
  }

  // ------------------------------------------------------------------ reads

  private summaries(folder?: string): Array<{ s: VaultNoteSummary; fm: Record<string, unknown>; abs: string; st: fs.Stats }> {
    const root = this.requireRoot();
    const scanRoot = folder ? resolveUnderRoot(root, folder) : root;
    const files = walkFiles(scanRoot, { extensions: ['.md'], maxFiles: 20000 });
    const out: Array<{ s: VaultNoteSummary; fm: Record<string, unknown>; abs: string; st: fs.Stats }> = [];
    for (const f of files) {
      try {
        const st = fs.statSync(f);
        const fm = st.size <= MAX_NOTE_BYTES ? this.head(f, st) : {};
        out.push({ s: summaryOf(toRelative(root, f), st, fm), fm, abs: f, st });
      } catch {
        // unreadable entries are skipped
      }
    }
    return out;
  }

  /** Every note under a folder (the whole vault when none is named), with its frontmatter's type, status and date. */
  listNotes(who: VaultWho, folder?: string): VaultNoteSummary[] {
    this.access(who, 'list', folder ?? '');
    return this.summaries(folder).map((x) => x.s);
  }

  /**
   * A note: its text, frontmatter (a plain object, or none), headings, the hash of its bytes, where it came from and when
   * it was read. Bounded: a note larger than the bound (4 MiB, or `maxBytes`) is refused, or with `partial` read up to
   * the bound and marked truncated; it is never read whole into memory.
   */
  readNote(who: VaultWho, relPath: string, opts: { partial?: boolean; maxBytes?: number } = {}): VaultNoteRead {
    this.access(who, 'read', String(relPath ?? ''));
    const root = this.requireRoot();
    const abs = resolveUnderRoot(root, relPath);
    if (!fs.existsSync(abs)) throw Object.assign(new Error(`Note not found: ${relPath}`), { code: 'NOT_FOUND' });
    const st = fs.statSync(abs);
    const max = Math.max(1, Math.min(opts.maxBytes ?? MAX_NOTE_BYTES, MAX_NOTE_BYTES));
    let raw: string, hash: string, truncated = false;
    if (st.size > max) {
      if (!opts.partial) throw new Error('Note too large to load');
      raw = readHead(abs, max);
      hash = sha256File(abs);
      truncated = true;
    } else ({ text: raw, hash } = this.text(abs, st));
    const parsed = parseFrontMatter(raw); // YAML only: front matter in another language is never run (security review C1)
    const fm = parsed?.data ?? {};
    const body = parsed?.content ?? raw;
    const headings: VaultNote['headings'] = [];
    raw.split('\n').forEach((line, i) => {
      const m = /^(#{1,6})\s+(.*)$/.exec(line);
      if (m) headings.push({ level: m[1]!.length, text: m[2]!.trim(), line: i + 1 });
    });
    const rel = toRelative(root, abs);
    return { ...summaryOf(rel, st, fm), frontmatter: fm, body, raw, sha256: sha256Text(raw), headings, hash, source: this.source([rel]), readAt: new Date().toISOString(), ...(truncated ? { truncated } : {}) };
  }

  /**
   * Case-insensitive text search: each note's first matching line (path, title, line and a short snippet), then title
   * matches. `only`: the notes this search may look at, by vault-relative path; a note it refuses is never opened, so a
   * search made for an agent reads nothing outside that agent's scope (vault/agent-tools.ts).
   */
  search(who: VaultWho, query: string, opts: { folder?: string; limit?: number; only?: (path: string) => boolean } = {}): VaultSearchResult {
    this.access(who, 'search', opts.folder ?? '');
    const readAt = new Date().toISOString();
    const q = query.trim().toLowerCase();
    if (!q) return { results: [], truncated: false, source: this.source([], opts.folder), readAt };
    const notes = this.summaries(opts.folder);
    const results: VaultSearchHit[] = [];
    const limit = opts.limit ?? 40;
    let truncated = false;
    for (const { s: n, abs, st } of notes) {
      if (n.size > MAX_NOTE_BYTES) continue;
      if (opts.only && !opts.only(n.path)) continue;
      let text: string;
      try {
        text = this.text(abs, st).text;
      } catch {
        continue;
      }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const idx = line.toLowerCase().indexOf(q);
        if (idx >= 0) {
          const start = Math.max(0, idx - 60);
          results.push({ path: n.path, title: n.title, snippet: line.slice(start, start + 180).trim(), line: i + 1 });
          break;
        }
      }
      if (n.title.toLowerCase().includes(q) && !results.some((r) => r.path === n.path)) {
        results.push({ path: n.path, title: n.title, snippet: '(title match)', line: 0 });
      }
      if (results.length >= limit) {
        truncated = true;
        break;
      }
    }
    return { results, truncated, source: this.source(results.map((r) => r.path), opts.folder), readAt };
  }

  /** One folder's notes, sub-folders and other files ('' for the top of the vault); dot-folders and dot-files are left out. */
  list(who: VaultWho, folder = ''): VaultListing {
    this.access(who, 'list', folder);
    const root = this.requireRoot();
    const abs = resolveUnderRoot(root, folder);
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw Object.assign(new Error(code === 'ENOENT' || code === 'ENOTDIR' ? `No folder "${folder}" in the vault.` : `The folder could not be read (${code}).`), { code: code === 'ENOENT' || code === 'ENOTDIR' ? 'NOT_FOUND' : 'UNAVAILABLE' });
    }
    const rel = toRelative(root, abs);
    const entries: VaultListEntry[] = [];
    let truncated = false;
    for (const d of dirents) {
      if (d.name.startsWith('.') || d.isSymbolicLink() || (!d.isDirectory() && !d.isFile())) continue;
      if (entries.length >= LIST_ENTRIES) {
        truncated = true;
        break;
      }
      const p = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) entries.push({ name: d.name, path: p, kind: 'folder' });
      else {
        const e: VaultListEntry = { name: d.name, path: p, kind: NOTE_RE.test(d.name) ? 'note' : 'file' };
        try {
          const st = fs.statSync(path.join(abs, d.name));
          e.size = st.size;
          e.mtime = st.mtime.toISOString();
        } catch {
          // listed without its size
        }
        entries.push(e);
      }
    }
    entries.sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    return { path: rel, entries, truncated, source: this.source([], rel), readAt: new Date().toISOString() };
  }

  /** Extract a section (by heading text) or the first N chars. */
  excerpt(who: VaultWho, relPath: string, opts: { heading?: string; maxChars?: number } = {}): { text: string; truncated: boolean; sha256: string } {
    const note = this.readNote(who, relPath);
    const maxChars = opts.maxChars ?? 3000;
    let text = note.raw;
    if (opts.heading) {
      const section = extractSection(note.raw, opts.heading);
      if (section) text = section.text;
    }
    const truncated = text.length > maxChars;
    return { text: truncated ? text.slice(0, maxChars) + '\n…' : text, truncated, sha256: note.sha256 };
  }

  /** The vault's explicit Markdown links as a graph (graph/markdown-links.ts), read through this service. */
  markdownLinks(who: VaultWho, opts: Omit<MarkdownLinksOptions, 'root'>): { bundle: GraphBundle; warnings: string[] } {
    this.access(who, 'read', opts.folder ?? '');
    return buildMarkdownLinksGraph({ ...opts, root: this.requireRoot() });
  }

  // ------------------------------------------------------------------ shaped reads, driven by the layout

  /** The folder the layout names for projects, decisions or the timeline, as it is spelled in the vault, or why there is none. */
  layoutFolder(who: VaultWho, what: 'projects' | 'decisions' | 'timeline'): { status: 'ok'; folder: string } | VaultShapedMiss {
    this.access(who, 'list', this.layout[what] ?? '');
    const readAt = new Date().toISOString();
    if (!this.available) return { status: 'unavailable', what, message: 'The vault is not available (not configured, or not found on this machine).', readAt };
    const folder = this.layout[what];
    if (!folder) return { status: 'not-configured', what, message: `This vault's layout names no ${what} folder. Set "vault": { "layout": { "${what}": "<folder>" } } in data/config.json to read it.`, readAt };
    let abs: string;
    try {
      abs = resolveUnderRoot(this.root!, folder);
    } catch {
      return { status: 'not-configured', what, folder, message: `The ${what} folder "${folder}" is not inside the vault.`, readAt };
    }
    let dir = false;
    try {
      dir = fs.statSync(abs).isDirectory();
    } catch {
      dir = false;
    }
    if (!dir) return { status: 'missing', what, folder, message: `The ${what} folder "${folder}" is not in this vault (${this.root}).`, readAt };
    return { status: 'ok', folder: toRelative(this.root!, abs) };
  }

  /** A project's context: its note (a top-level note of the projects folder, by title or path), its sub-folder's notes and its decisions. */
  projectContext(who: VaultWho, project: string): VaultShaped<ProjectContext> {
    const f = this.layoutFolder(who, 'projects');
    if (f.status !== 'ok') return f;
    const readAt = new Date().toISOString();
    const want = String(project ?? '').trim().replace(/\\/g, '/');
    const top = this.summaries(f.folder).filter((x) => same(x.s.folder, f.folder));
    const hit = top.find((x) => same(x.s.path, want) || x.s.title.toLowerCase() === want.replace(/\.md$/i, '').toLowerCase());
    if (!hit) return { status: 'not-found', what: 'projects', folder: f.folder, message: `No project note "${want}" at the top of "${f.folder}".`, readAt };
    const note = this.readNote(who, hit.s.path);
    const title = hit.s.title;
    const sub = `${f.folder}/${title}`;
    const deep = this.listNotes(who, sub).filter((n) => n.path !== hit.s.path);
    const d = this.layoutFolder(who, 'decisions');
    const decisions: VaultNoteRead[] = [], skipped: string[] = [];
    if (d.status === 'ok') {
      const lower = title.toLowerCase(), own = `${d.folder}/${title}`.toLowerCase();
      for (const x of this.summaries(d.folder)) {
        // named after it: its name, then nothing or a break ("Alpha Decisions", "Alpha - storage"), never "Alphabet"
        const t = x.s.title.toLowerCase(), named = t.startsWith(lower) && (t.length === lower.length || /^[\s\-_:(—–]/.test(t.slice(lower.length)));
        const inOwn = x.s.folder.toLowerCase() === own || x.s.folder.toLowerCase().startsWith(`${own}/`);
        const says = [x.fm.project, ...(Array.isArray(x.fm.projects) ? x.fm.projects : [])].some((p) => typeof p === 'string' && p.trim().toLowerCase() === lower);
        if (!named && !inOwn && !says) continue;
        if (decisions.length >= MAX_DECISIONS) {
          skipped.push(x.s.path);
          continue;
        }
        try {
          decisions.push(this.readNote(who, x.s.path));
        } catch {
          skipped.push(x.s.path);
        }
      }
    }
    return {
      status: 'ok', what: 'projects', folder: f.folder, readAt,
      data: { project: title, note, deep, decisions, decisionsStatus: d.status, ...(d.status !== 'ok' ? { decisionsMessage: d.message } : {}), skipped },
      source: this.source([note.path, ...deep.map((n) => n.path), ...decisions.map((n) => n.path)], f.folder),
    };
  }

  /** The decision notes, by path. */
  decisions(who: VaultWho): VaultShaped<VaultNoteSummary[]> {
    const f = this.layoutFolder(who, 'decisions');
    if (f.status !== 'ok') return f;
    const notes = this.listNotes(who, f.folder).sort((a, b) => a.path.localeCompare(b.path));
    return { status: 'ok', what: 'decisions', folder: f.folder, data: notes, source: this.source(notes.map((n) => n.path), f.folder), readAt: new Date().toISOString() };
  }

  /** The timeline's notes, newest first (dated names sort by date), and the newest one read. */
  timeline(who: VaultWho, opts: { limit?: number } = {}): VaultShaped<TimelineData> {
    const f = this.layoutFolder(who, 'timeline');
    if (f.status !== 'ok') return f;
    const notes = this.listNotes(who, f.folder).sort((a, b) => b.path.localeCompare(a.path, undefined, { numeric: true })).slice(0, Math.max(1, Math.min(opts.limit ?? 24, 500)));
    let latest: VaultNoteRead | undefined;
    for (const n of notes) {
      try {
        latest = this.readNote(who, n.path, { partial: true });
        break;
      } catch {
        // the next one
      }
    }
    return { status: 'ok', what: 'timeline', folder: f.folder, data: { notes, ...(latest ? { latest } : {}) }, source: this.source(notes.map((n) => n.path), f.folder), readAt: new Date().toISOString() };
  }

  /** The notes every new agent should be given first, in the layout's order; a note the vault lacks is said, not dropped. */
  essentials(who: VaultWho): VaultShaped<EssentialNote[]> {
    const readAt = new Date().toISOString();
    if (!this.available) return { status: 'unavailable', what: 'essentials', message: 'The vault is not available (not configured, or not found on this machine).', readAt };
    if (!this.layout.essentials.length) return { status: 'not-configured', what: 'essentials', message: 'This vault\'s layout names no essential notes. Set "vault": { "layout": { "essentials": ["<note>"] } } in data/config.json.', readAt };
    const data: EssentialNote[] = this.layout.essentials.map((p) => {
      try {
        return { path: p, note: this.readNote(who, p, { partial: true }) };
      } catch {
        return { path: p, missing: true };
      }
    });
    if (data.every((e) => e.missing)) return { status: 'missing', what: 'essentials', message: `None of the essential notes is in this vault: ${this.layout.essentials.join(', ')}.`, readAt };
    return { status: 'ok', what: 'essentials', data, source: this.source(data.filter((e) => e.note).map((e) => e.note!.path)), readAt };
  }

  // ------------------------------------------------------------------ the one write, and the history (upgrade plan 2.0)

  /** The writer, or why there is none: no vault, or no history store to keep versions in. */
  private writer(rel: string): VaultWriter | VaultWriteRefused {
    if (!this.available) return { ok: false, kind: 'refused', code: 'UNAVAILABLE', message: 'The vault is not available.', path: rel };
    if (!this.opts.historyDir) return { ok: false, kind: 'refused', code: 'UNAVAILABLE', message: 'Vault writes need the vault history store, which is not set up here. Nothing was written.', path: rel };
    this.writerCache ??= new VaultWriter(this.root!, new VaultHistory(this.opts.historyDir, this.root!, this.opts.history), { faults: this.opts.faults });
    return this.writerCache;
  }

  /** Forgets what is cached for a note the writer changed (its modified time would say so too; this is at once). */
  private changed(rel: string): void {
    try {
      this.forget(this.key(resolveUnderRoot(this.root!, rel)));
    } catch {
      // nothing cached for a path that is not one
    }
  }

  /** Calls a listener with each note the app itself writes, restores or recovers, after the change; returns the way to stop.
   * A listener that throws changes nothing here. */
  onWrite(listener: (rel: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private told(rel: string): void {
    for (const listener of this.listeners) try { listener(rel); } catch { /* a listener never undoes a write */ }
  }

  /** The history store, when there is one (the command line and the tests read it). */
  get history(): VaultHistory | undefined {
    const w = this.writer('');
    return 'history' in w ? w.history : undefined;
  }

  /** The note a write to this vault-relative path would change (the writer's name rules on the path as asked and on its real
   * path), or why it cannot be written. Reads nothing of the note. */
  writeTarget(rel: string): { rel: string; abs: string } | VaultWriteRefused {
    const w = this.writer(String(rel ?? ''));
    return 'ok' in w ? w : w.target(rel);
  }

  /** The one write: keeps the previous version, then replaces the note atomically; refuses a note that changed since it was read. */
  write(who: VaultWho, req: VaultWriteRequest): VaultWriteResult {
    this.access(who, 'write', String(req.path ?? ''));
    const w = this.writer(String(req.path ?? ''));
    if ('ok' in w) return w;
    const r = w.write(who, req);
    this.changed(r.path);
    if (r.ok) this.told(r.path);
    return r;
  }

  /** A note's kept versions, newest first. */
  versions(who: VaultWho, rel: string): VaultVersion[] {
    this.access(who, 'history', rel);
    const w = this.writer(rel);
    if ('ok' in w) return [];
    const t = w.target(rel);
    return w.history.versions('ok' in t ? rel : t.rel);
  }

  restore(who: VaultWho, rel: string, versionId: string, why: string, opts: { dryRun?: boolean } = {}): RestoreItem | VaultWriteRefused {
    this.access(who, 'restore', rel);
    const w = this.writer(rel);
    if ('ok' in w) return w;
    const t = w.target(rel);
    const r = w.restore(who, 'ok' in t ? rel : t.rel, versionId, why, opts);
    this.changed(r.path);
    if (!opts.dryRun && 'result' in r && r.result?.ok) this.told(r.path);
    return r;
  }

  restoreSince(who: VaultWho, since: string, why: string, opts: { dryRun?: boolean } = {}): ReturnType<VaultWriter['restoreSince']> {
    this.access(who, 'restore', '');
    const w = this.writer('');
    if ('ok' in w) return w;
    const r = w.restoreSince(who, since, why, opts);
    if ('items' in r) for (const i of r.items) { this.changed(i.path); if (!opts.dryRun && 'result' in i && i.result?.ok) this.told(i.path); }
    return r;
  }

  recover(who: VaultWho, opts: { dryRun?: boolean; repair?: boolean } = {}): RecoveryReport | VaultWriteRefused {
    this.access(who, 'recover', '');
    const w = this.writer('');
    if ('ok' in w) return w;
    const r = w.recover(who, opts);
    for (const s of r.suspect) { this.changed(s.path); if (s.repaired?.ok) this.told(s.path); }
    return r;
  }
}

export interface SectionSpan {
  startLine: number; // index of heading line
  endLine: number; // exclusive
  text: string;
}

/** Find a section by exact heading text (any level). Returns the span covering the heading and its body until the next heading of same or higher level. */
export function extractSection(raw: string, heading: string): SectionSpan | undefined {
  const lines = raw.split('\n');
  const target = heading.trim().toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.*)$/.exec(lines[i]!);
    if (!m) continue;
    if (m[2]!.trim().toLowerCase() !== target) continue;
    const level = m[1]!.length;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const mm = /^(#{1,6})\s+/.exec(lines[j]!);
      if (mm && mm[1]!.length <= level) break;
    }
    return { startLine: i, endLine: j, text: lines.slice(i, j).join('\n') };
  }
  return undefined;
}
