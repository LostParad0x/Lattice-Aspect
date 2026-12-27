import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { sha256Buffer } from '../lib/hash.js';
import { LoopSlice, nextLoopTurn } from '../lib/loop-yield.js';
import { isInside, looksLikeSecretPath } from '../lib/paths.js';
import { localManagedPath, supportedManagedPath } from '../agents/managed/path-policy.js';
import type { MemoryService } from '../memory.js';
import type { Store } from '../store.js';
import type { TrustService } from '../trust/service.js';
import { MAX_NOTE_BYTES, type VaultService } from '../vault.js';
import { writeFileAtomic, type VaultHistory } from './history.js';
import { NOTE_EXTS, type VaultWho } from './types.js';
import { RUNTIME_NAME, runtimeLabel } from '../../shared/identity.js';
import type { AgentPrincipal, Decision } from '../../shared/trust.js';
import type { VaultArea } from '../../shared/vault-areas.js';

/**
 * Direct writes to the vault by Trusted agents, reviewed after the fact (the owner, 2026-11-10). Whether an agent may is decided by the
 * trust model (TrustService.writesVaultDirectly), never here. This keeps what lets the owner see and undo what changed in
 * his notes while such an agent's turn ran:
 *
 *  - a shadow: before such a turn, a copy of every note of the vault as it is, kept in the app's own state beside the
 *    vault's history store (never in the vault). Incremental while turns follow one another: only a note whose size or
 *    modified time changed since the last look is read and copied again; copies are kept once per content. Bounded by the
 *    history store's own byte limit and by DIRECT_LIMITS (notes walked, folder depth); what does not fit is said plainly
 *    and the turn still runs. It is deleted as soon as no such turn is open (review of 2026-11-10: a plaintext copy of the
 *    notes stays no longer than a turn needs it), so each first turn after a pause copies the notes again: in slices that
 *    give the event loop back, the turn starting only once the copy is complete (begin; second review, N2).
 *  - a look at each turn's start and end, however it ends: every note changed, created or removed since the last look
 *    becomes a version in the vault's history holding the earlier content and an entry in the list Memory review shows for
 *    applied changes, undone through the same undo while the note is still what was left (MemoryService.undo).
 *  - who changed it (review of 2026-11-10): anything on this PC may change a note while a turn runs (the owner in
 *    Obsidian, another program, an agent's command). A change is said to be an agent's ("changed directly by"), and is in
 *    the trust model's record as its write, only when that runtime's own reported tool calls in the turn named the note
 *    (observe: Claude's Write and Edit, Codex's file changes, an ACP runtime's edit, delete and move); a call that reported
 *    failure, or never reported its end, names nothing. Every other change is listed all the same, with its before and
 *    after and its Undo, as changed during the turn, claiming no author. Several turns at once: a change named by one is
 *    that one's; named by several, it
 *    is listed as changed while they ran at once, which one cannot be told; named by none, as changed while they ran.
 *  - between two looks the set of open turns does not change (each start and end is a look). A turn an earlier run of the
 *    app never saw end (it stopped: a crash, a reboot) is settled when the app starts again (settleUnfinished, off the
 *    event loop's way and bounded): what changed since is listed as changed since a turn that did not finish, with no
 *    author, and the turn is closed. Changes while no such turn runs are not the app's to list: the next start takes the
 *    notes as they are.
 *  - the app's own writes (the one write: a proposal applied at once, an editor save, Strata's writes; restores: an undo)
 *    are taken into the shadow as they happen, so they are never listed again as a change during a turn (the memory queue
 *    and the history already know them); a change made just before one is still listed.
 *  - no turn stays open after it ended: begin opens a turn only once its record is saved, and end closes it whatever
 *    throws and whether or not the vault can be read then (it says so when it could not compare).
 *  - Local Strata, whose file tools the app runs itself, writes a note through the vault's one write (noteWriter): its own
 *    tool wrote it, so the version is kept and listed at once as its change, with no shadow.
 *
 * Only notes: a file ending in .md, .markdown or .txt, no dot-folder or dot-file on its way (.obsidian, .git, .trash), no
 * name that looks like it holds credentials. The trust record holds paths and counts, never a note's text.
 */

export const DIRECT_LIMITS = { notes: 20_000, depth: 32, listed: 500, open: 32, blobs: 100_000, named: 2_000 } as const;
/** How long the comparison at startup for turns an earlier run left open may take before it gives up (it then says so). */
export const STARTUP_SETTLE_MS = 120_000;
/** How long System › Health says that the startup comparison gave up (DirectVaultWrites.unlisted). */
export const UNLISTED_NOTICE_MS = 7 * 24 * 60 * 60_000;
const CASELESS = process.platform === 'win32' || process.platform === 'darwin';
const keyOf = (rel: string) => (CASELESS ? rel.toLowerCase() : rel);

/** Whether a vault-relative path ("/"-separated) is a note an agent may change directly. */
export function directNote(rel: string): boolean {
  const parts = String(rel ?? '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length || parts.some((s) => s.startsWith('.') || s === '..')) return false;
  return NOTE_EXTS.includes(path.extname(parts[parts.length - 1]!).toLowerCase()) && !looksLikeSecretPath(`/${parts.join('/')}`);
}

/** The edit, deletion and move kinds of an ACP tool call (acp-turn.ts WRITE_KINDS, kept here so the vault imports no adapter). */
const ACP_CHANGES = new Set(['edit', 'delete', 'move']);
/** An event as an adapter sends it (contract.ts RuntimeSink.event): the fields read here. */
export interface ReportedEvent { kind?: string; itemId?: string; sourceId?: string; detail?: Record<string, unknown> }

/**
 * The files a runtime's own reported tool call says it changes, from the event its adapter already sends (review of
 * 2026-11-10): Claude's Write and Edit (claude.ts: a 'change' event whose arguments name file_path), Codex's file changes
 * (codex.ts: the fileChange item's changes[].path), and an ACP runtime's edit, deletion or move (Grok and Local · Hermes,
 * acp-turn.ts: the paths its tool call names). failed: the call reported that it failed, so it changed nothing. Gemini and
 * Cursor send no path with their tool events, and a shell command names none: undefined, so there is no such evidence.
 * Only the call's completion is evidence (review of 2026-11-10): a Write proposed, a file change started or an edit pending
 * that never reported its end (the turn was interrupted first, or the call was refused and its result never came) names
 * nothing, so its note is listed with no author.
 * A Codex subagent's completed file change (2026-11-11, second review of the Trusted work): codex.ts records what a turn's
 * subagents do in Runtime activity, a diagnostic whose detail names the subagent; its paths are evidence for the turn that
 * started it, said to be "through a subagent".
 */
export function reportedChange(runtime: string, event: ReportedEvent): { item: string; paths: string[]; failed: boolean; subagent?: true } | undefined {
  if (!event || !event.detail || typeof event.detail !== 'object') return undefined;
  const subagent = runtime === 'codex' && event.kind === 'diagnostic' && !!(event.detail as { subagent?: unknown }).subagent;
  if (event.kind !== 'change' && !subagent) return undefined;
  const d = event.detail, item = String(event.itemId ?? event.sourceId ?? '').slice(0, 200);
  if (d.phase !== 'completed' && d.phase !== 'failed') return undefined;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.slice(0, 32).filter((p): p is string => typeof p === 'string' && !!p) : []);
  let paths: string[] = [], failed = false;
  if (runtime === 'claude') {
    if (d.name !== 'Write' && d.name !== 'Edit') return undefined;
    const file = (d.arguments as { file_path?: unknown } | undefined)?.file_path;
    paths = typeof file === 'string' && file ? [file] : [];
    failed = d.error === true;
  } else if (runtime === 'codex') {
    if (d.type !== 'fileChange') return undefined;
    paths = strings(Array.isArray(d.changes) ? d.changes.map((c) => (c && typeof c === 'object' ? (c as { path?: unknown }).path : undefined)) : []);
    failed = d.error === true;
  } else if (runtime === 'grok' || runtime === 'local') {
    if (typeof d.toolKind !== 'string' || !ACP_CHANGES.has(d.toolKind)) return undefined;
    paths = strings(d.paths);
    failed = d.phase === 'failed';
  } else return undefined;
  if (!item || (!paths.length && !failed)) return undefined;
  return { item, paths, failed, ...(subagent ? { subagent: true as const } : {}) };
}

export interface DirectTurnInput { sessionId: string; actionId: string; runtime: string; title: string; projectId?: string; principal: AgentPrincipal }
/** A note as the shadow last saw it. hash: of its bytes (null: larger than a note may be, not read). kept: a copy exists. */
interface Entry { path: string; size: number; mtimeMs: number; hash: string | null; kept: boolean }
interface OpenTurn extends DirectTurnInput { since: string; decision: Decision }
interface ShadowIndex { v: 1; at?: string; notes: Record<string, Entry>; open: OpenTurn[]; over?: { notes: number; bytes: number }; truncated?: boolean }
type Change = { rel: string; change: 'changed' | 'created' | 'removed'; earlier?: Entry; now?: Entry };
type Walked = { files: Map<string, { path: string; abs: string; size: number; mtimeMs: number }>; truncated: boolean };
type Looked = { next: Record<string, Entry>; changes: Change[]; over: { notes: number; bytes: number }; truncated: boolean };
/** by: the turns whose own reported tool calls named the note (empty: no author is claimed). */
export interface DirectChange { path: string; change: Change['change']; versionId: string | null; proposalId?: string; during: string[]; by: string[]; unfinished?: true }

/** What Local Strata's file tools use for a note of the vault (local-tools.ts): whether it may be changed (asked before
 * anything is read), its text, and the one write. Each holds the note to the same rules and decision as the write. */
export interface VaultNoteWriter {
  root: string;
  check(rel: string): { ok: true; rel: string } | { ok: false; message: string };
  read(rel: string): { text: string; hash: string } | undefined;
  write(rel: string, content: string, baseHash: string | null): { ok: true; path: string; created: boolean } | { ok: false; message: string };
}

const label = (t: Pick<DirectTurnInput, 'runtime' | 'title'>) => `${t.runtime in RUNTIME_NAME ? runtimeLabel(t.runtime as keyof typeof RUNTIME_NAME) : t.runtime} · ${t.title}`.slice(0, 100);
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listOf = (paths: string[]) => `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ', …' : ''}`;
export class DirectVaultWrites {
  private index?: ShadowIndex;
  /** Turns begun by this run of the app; any other open turn in the index was left by an earlier run. */
  private readonly live = new Set<string>();
  /** Per open turn of this run: the notes its runtime's own reported tool calls named (by call), and the calls that failed. */
  private readonly evidence = new Map<string, { named: Map<string, Set<string>>; failed: Set<string>; subagent?: Set<string> }>();
  /** The shadow's folder, once known (the vault's history store names it); kept so a turn can close while the vault is away. */
  private shadowDir?: string;
  private vaultSpellings?: { root: string; spellings: string[] };
  private settling?: Promise<DirectChange[]>;
  private closed = false;
  private readonly now: () => number;
  /**
   * Begins, ends and the startup comparison run one after another (reviews of 2026-11-10, N2 and item 8): each takes its
   * look in slices, so the service answers meanwhile, and none sees the shadow half changed by another. queued: how many
   * wait their turn (the startup comparison gives way to a waiting begin, which settles its turns itself).
   */
  private ops: Promise<unknown> = Promise.resolve();
  private queued = 0;
  /** A begin's or an end's look is running: what the app itself writes meanwhile is told apart (appWrote). */
  private looking = false;
  /** Notes the app wrote while a begin's look ran with no turn open (key → path): taken as they are once the look is done. */
  private readonly wroteDuringLook = new Map<string, string>();
  /** While what a look found is being recorded in slices (settle): the notes the app itself writes meanwhile, taken (appWrote)
   * only once the shadow is what the look found, so the look's older copy never overwrites them. */
  private deferred?: Set<string>;

  constructor(private readonly deps: { vault: VaultService; memory: MemoryService; trust: TrustService; store?: Store; now?: () => number }) {
    this.now = deps.now ?? Date.now;
    deps.vault.onWrite((rel) => this.appWrote(rel));
  }

  private get history(): VaultHistory | undefined { return this.deps.vault.available ? this.deps.vault.history : undefined; }
  /** Whether direct writes can be reviewed here: a vault and its history store. Without them no agent is given them. */
  ready(): boolean { return !!this.deps.vault.root && this.deps.vault.available && !!this.history; }
  private get dir(): string | undefined {
    const h = this.history;
    if (h) this.shadowDir = path.join(h.dir, 'shadow');
    return this.shadowDir;
  }
  private blobFile(hash: string): string { return path.join(this.dir!, 'blobs', `${hash}.bin`); }

  private load(): ShadowIndex {
    if (this.index) return this.index;
    let idx: ShadowIndex = { v: 1, notes: {}, open: [] };
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir!, 'index.json'), 'utf8')) as ShadowIndex;
      if (raw && raw.v === 1 && raw.notes && typeof raw.notes === 'object' && Array.isArray(raw.open)) idx = raw;
    } catch { /* none yet, or unreadable: the next look reads every note again */ }
    this.index = idx;
    return idx;
  }

  private save(idx: ShadowIndex): void {
    const dir = this.dir;
    if (!dir) throw new Error('The vault history store is not known here.');
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(path.join(dir, 'index.json'), JSON.stringify(idx));
  }

  /** One piece of shadow work after the others (ops): a begin, an end or the startup comparison. */
  private run<T>(op: () => Promise<T>): Promise<T> {
    this.queued++;
    const p = this.ops.then(() => { this.queued--; return op(); });
    this.ops = p.catch(() => undefined);
    return p;
  }

  /**
   * Deletes the shadow (its copies of the notes and its index) once no turn is open: nothing needs it until the next
   * covered turn, which takes the notes as they are then. The index is emptied first, so a copy Windows will not let go of
   * at once is never compared against again; what is left goes at the next drop. The copies go a few at a time, the event
   * loop given back between (third review, item 8: 2,000 copies at once held the loop for most of a second), except while
   * the service stops. Only from within a piece of shadow work (run), so no turn opens while it runs.
   */
  private async dropShadow(): Promise<void> {
    this.index = { v: 1, notes: {}, open: [] };
    const dir = this.dir;
    if (!dir || !fs.existsSync(dir)) return;
    try { writeFileAtomic(path.join(dir, 'index.json'), JSON.stringify(this.index)); } catch { /* removed below, or at the next drop */ }
    const blobs = path.join(dir, 'blobs'), slice = new LoopSlice();
    let names: string[] = [];
    try { names = fs.readdirSync(blobs); } catch { names = []; }
    for (const n of names.slice(0, DIRECT_LIMITS.blobs)) {
      try { fs.rmSync(path.join(blobs, n), { force: true }); } catch { /* the next drop */ }
      if (slice.due && !this.closed) await slice.pause();
    }
    try { fs.rmSync(blobs, { recursive: true, force: true, maxRetries: 2 }); } catch { /* the next drop */ }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 }); } catch { /* the next drop */ }
  }

  /**
   * One look in slices that give the event loop back (lib/loop-yield.ts), then what it found merged with what the app itself
   * wrote meanwhile (appWrote): such a note is the shadow's as appWrote left it, or, with no turn open, as it is now, and is
   * never listed as a change. While the service stops, a begin's look stops (it throws) and an end's finishes at once.
   */
  private async lookSliced(idx: ShadowIndex, opts: { keep?: boolean; finish?: boolean }): Promise<{ next: Record<string, Entry>; changes: Change[]; looked: Looked }> {
    const base = { ...idx.notes }, steps = this.look(base, opts), slice = new LoopSlice();
    let looked: Looked;
    for (;;) {
      const r = steps.next();
      if (r.done) { looked = r.value; break; }
      if (this.closed && !opts.finish) throw new Error('Lattice Aspect is stopping.');
      if (slice.due && !this.closed) await slice.pause();
    }
    const touched = (key: string) => idx.notes[key] !== base[key] || this.wroteDuringLook.has(key);
    const next = { ...looked.next };
    for (const key of new Set([...Object.keys(base), ...Object.keys(idx.notes)])) if (idx.notes[key] !== base[key]) { if (idx.notes[key]) next[key] = idx.notes[key]!; else delete next[key]; }
    for (const [key, rel] of this.wroteDuringLook) { const now = this.takeNow(rel); if (now) next[key] = now; else delete next[key]; }
    const changes = looked.changes.filter((c) => !touched(keyOf(c.rel)));
    this.wroteDuringLook.clear();
    return { next, changes, looked };
  }

  /** A copy of a note's bytes, once per content. No fsync: it is content-addressed and blob() checks the hash on every read,
   * so a copy cut short by a crash is never used (review of 2026-11-10: an fsync per note held the first look). */
  private keep(hash: string, bytes: Buffer): void {
    const f = this.blobFile(hash);
    if (fs.existsSync(f)) return;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${randomBytes(4).toString('hex')}.tmp`;
    try { fs.writeFileSync(tmp, bytes, { flag: 'wx' }); fs.renameSync(tmp, f); } catch (error) { fs.rmSync(tmp, { force: true }); throw error; }
  }

  private blob(hash: string): Buffer | undefined {
    try { const b = fs.readFileSync(this.blobFile(hash)); return sha256Buffer(b) === hash ? b : undefined; } catch { return undefined; }
  }

  /** Every note of the vault, bounded: no links followed, no dot-folder entered, at most DIRECT_LIMITS.notes notes. A step
   * after each folder and each note, so the startup comparison can give the event loop back between them. */
  private *walk(): Generator<void, Walked> {
    const files: Walked['files'] = new Map();
    const stack: Array<{ dir: string; rel: string; depth: number }> = [{ dir: this.deps.vault.root!, rel: '', depth: 0 }];
    while (stack.length) {
      const { dir, rel, depth } = stack.pop()!;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      yield;
      entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
      for (const e of entries) {
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
        const r = rel ? `${rel}/${e.name}` : e.name, abs = path.join(dir, e.name);
        if (e.isDirectory()) { if (depth + 1 < DIRECT_LIMITS.depth) stack.push({ dir: abs, rel: r, depth: depth + 1 }); continue; }
        if (!e.isFile() || !directNote(r)) continue;
        if (files.size >= DIRECT_LIMITS.notes) return { files, truncated: true };
        try { const st = fs.statSync(abs); files.set(keyOf(r), { path: r, abs, size: st.size, mtimeMs: st.mtimeMs }); } catch { /* gone this instant */ }
        yield;
      }
    }
    return { files, truncated: false };
  }

  /**
   * One look: the notes now against `base` (the shadow). Reads only a note whose size or modified time changed (or that is
   * new), copies its content when the history store's byte limit leaves room (keep: false when the shadow is about to be
   * dropped, so nothing is copied for nothing), and says what changed. Changes nothing yet.
   */
  private *look(base: Record<string, Entry>, opts: { keep?: boolean } = {}): Generator<void, Looked> {
    const keepCopies = opts.keep !== false;
    const { files, truncated } = yield* this.walk(), max = this.history!.limits.maxBytes;
    const next: Record<string, Entry> = {}, changes: Change[] = [], counted = new Set<string>();
    let used = 0;
    const count = (e: Entry) => { if (e.kept && e.hash && !counted.has(e.hash)) { counted.add(e.hash); used += e.size; } };
    const pending: Array<[string, { path: string; abs: string; size: number; mtimeMs: number }, Entry | undefined]> = [];
    // what is unchanged keeps its copy and its place in the limit first
    for (const [key, f] of files) {
      const b = base[key];
      if (b && b.size === f.size && b.mtimeMs === f.mtimeMs) { next[key] = { ...b, path: f.path }; count(next[key]!); } else pending.push([key, f, b]);
    }
    for (const [key, f, b] of pending) {
      let bytes: Buffer | undefined, hash: string | null = null;
      if (f.size <= MAX_NOTE_BYTES) {
        try { bytes = fs.readFileSync(f.abs); hash = sha256Buffer(bytes); } catch { if (b) next[key] = b; continue; }
      }
      const size = bytes?.length ?? f.size;
      let kept = false;
      if (keepCopies && bytes && hash && (counted.has(hash) || used + size <= max)) {
        try { this.keep(hash, bytes); kept = true; if (!counted.has(hash)) { counted.add(hash); used += size; } } catch { kept = false; }
      }
      const entry: Entry = { path: f.path, size, mtimeMs: f.mtimeMs, hash, kept };
      next[key] = entry;
      if (!b) changes.push({ rel: f.path, change: 'created', now: entry });
      else if (!(b.hash && hash && b.hash === hash)) changes.push({ rel: f.path, change: 'changed', earlier: b, now: entry });
      yield;
    }
    for (const [key, b] of Object.entries(base)) {
      if (files.has(key)) continue;
      let there = false;
      try { there = fs.lstatSync(path.join(this.deps.vault.root!, ...b.path.split('/'))).isFile(); } catch { there = false; }
      // not walked (past the bound) but still there: kept as it was
      if (there) { next[key] = b; count(b); continue; }
      changes.push({ rel: b.path, change: 'removed', earlier: b });
    }
    const over = Object.values(next).filter((e) => !e.kept);
    return { next, changes, over: { notes: over.length, bytes: over.reduce((s, e) => s + e.size, 0) }, truncated };
  }

  /**
   * The vault-relative key of a path a runtime named (resolved against its folder), when it is a note of the vault. The path
   * is untrusted text (for Claude, the model's own file_path, seen even when the call is then refused), so nothing on disk
   * is asked about it until it has passed, in this order (review of 2026-11-10, N1): a spelling the managed path check
   * accepts (never a network path, a device, a drive-relative or 8.3 spelling, a stream or trailing dots: path-policy.ts
   * supportedManagedPath), then lexically inside the vault folder (by its stated or its real spelling, the app's own
   * configuration). Only then is it resolved, one part at a time (localManagedPath: a link to a network or device target is
   * refused before it is followed), and the note is the one its real path names. So naming \\host\share\n.md makes this
   * process open no connection and wait on none. A path that reaches the vault only through a link outside it is not
   * credited: that change is still listed, with no author.
   */
  private noteKey(cwd: string, raw: string): string | undefined {
    const root = this.deps.vault.root;
    if (!root || typeof raw !== 'string' || !raw || raw.length > 2048 || raw.includes('\0') || /^[\\/]{2}|^[a-z]:(?![\\/])/i.test(raw)) return undefined;
    if (this.vaultSpellings?.root !== root) {
      const spellings = [path.resolve(root)];
      try { const real = fs.realpathSync.native(root); if (!spellings.includes(path.resolve(real))) spellings.push(path.resolve(real)); } catch { /* the stated path only */ }
      this.vaultSpellings = { root, spellings };
    }
    const abs = path.resolve(cwd || root, raw), spellings = this.vaultSpellings.spellings;
    // a name such as draft~1.md is a note's own (third review, 7): the note is keyed by its real path, so a short name that
    // stands for another folder (OBSIDI~1) is that folder and is no note
    if (!supportedManagedPath(abs, true) || !spellings.some((v) => isInside(v, abs))) return undefined;
    const real = localManagedPath(abs, true, 0, undefined, true);
    if (!real) return undefined;
    for (const v of spellings) {
      const rel = path.relative(v, real);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
      const r = rel.split(path.sep).join('/');
      return directNote(r) ? keyOf(r) : undefined;
    }
    return undefined;
  }

  /**
   * An event the turn's runtime reported (the service hands each one of a covered turn here): when it is a tool call that
   * changes files and names a note of the vault, the note is that turn's own (reportedChange). A call reported as failed
   * names nothing. Only turns of this run, bounded.
   */
  observe(actionId: string, runtime: string, cwd: string, event: ReportedEvent): void {
    if (!this.live.has(actionId)) return;
    const r = reportedChange(runtime, event);
    if (!r) return;
    let e = this.evidence.get(actionId);
    if (!e) this.evidence.set(actionId, (e = { named: new Map(), failed: new Set() }));
    if (r.failed) { if (e.failed.size < DIRECT_LIMITS.named) e.failed.add(r.item); return; }
    if (r.subagent) { e.subagent ??= new Set(); if (e.subagent.size < DIRECT_LIMITS.named) e.subagent.add(r.item); }
    for (const raw of r.paths) {
      const key = this.noteKey(cwd, raw);
      if (!key) continue;
      const items = e.named.get(key);
      if (items) { if (items.size < 32) items.add(r.item); } else if (e.named.size < DIRECT_LIMITS.named) e.named.set(key, new Set([r.item]));
    }
  }

  /** Whether this turn's own reported tool calls named the note (and not only in calls that failed). */
  private named(actionId: string, rel: string): boolean {
    const e = this.evidence.get(actionId), items = e?.named.get(keyOf(rel));
    return !!items && [...items].some((item) => !e!.failed.has(item));
  }
  /** Whether every call of this turn that named the note was a subagent's (codex.ts): the note is the turn's "through a subagent". */
  private throughSubagent(actionId: string, rel: string): boolean {
    const e = this.evidence.get(actionId), items = [...(e?.named.get(keyOf(rel)) ?? [])].filter((item) => !e!.failed.has(item));
    return !!items.length && items.every((item) => !!e!.subagent?.has(item));
  }

  /**
   * Each change as a version holding the earlier content and an entry in Memory review, for the turns open while it
   * happened; then the record. Who changed it is said only from the turns' own reported calls (named); a turn an earlier
   * run left open (unfinished) has none. At once (record), or giving the event loop back between changes (recordSliced:
   * each change writes a version and an entry, about 12 ms apiece measured on the owner's PC, 2026-11-11).
   */
  private record(changes: Change[], during: OpenTurn[]): DirectChange[] {
    const steps = this.recording(changes, during);
    for (;;) { const r = steps.next(); if (r.done) return r.value; }
  }

  private async recordSliced(changes: Change[], during: OpenTurn[]): Promise<DirectChange[]> {
    const steps = this.recording(changes, during), slice = new LoopSlice();
    for (;;) {
      const r = steps.next();
      if (r.done) return r.value;
      if (slice.due && !this.closed) await slice.pause();
    }
  }

  private *recording(changes: Change[], during: OpenTurn[]): Generator<void, DirectChange[]> {
    if (!changes.length || !during.length) return [];
    const history = this.history!, together = during.length > 1, unfinished = during.every((t) => !this.live.has(t.actionId));
    const ref = (t: OpenTurn) => ({ id: t.sessionId, runtime: t.runtime, title: t.title.slice(0, 120), actionId: t.actionId });
    const author = (t: OpenTurn, rel: string) => ({ ...ref(t), ...(this.throughSubagent(t.actionId, rel) ? { through: 'subagent' as const } : {}) });
    const turns = during.map(ref), names = during.map(label);
    const out: DirectChange[] = [];
    let captured = 0;
    for (const c of changes.slice(0, DIRECT_LIMITS.notes)) {
      const by = unfinished ? [] : during.filter((t) => this.live.has(t.actionId) && this.named(t.actionId, c.rel));
      const byNames = by.map((t) => `${label(t)}${this.throughSubagent(t.actionId, c.rel) ? ' through a subagent' : ''}`);
      const who: VaultWho = by.length
        ? { kind: 'agent', via: 'direct-write', id: by[0]!.sessionId, runtime: by[0]!.runtime, action: by[0]!.actionId, ...(by.length > 1 ? { together: by.map((t) => t.sessionId.slice(0, 8)).join(',') } : {}) }
        : { kind: 'unknown', via: 'direct-write', during: during.map((t) => t.actionId).join(',').slice(0, 200), ...(unfinished ? { unfinished: true } : {}) };
      const why = by.length === 1 ? `Changed directly by ${byNames[0]}` : by.length ? `Changed directly while ${byNames.join(' and ')} ran at once` : unfinished ? `Changed since the turn${together ? 's' : ''} of ${names.join(' and ')} that did not finish (who changed it cannot be told)` : `Changed while ${names.join(' and ')} ${together ? 'ran at once' : 'ran'} (who changed it cannot be told)`;
      const replacedBy = c.now?.hash ?? null;
      let versionId: string | null = null, noCopy: string | undefined;
      try {
        if (c.change === 'created') {
          if (replacedBy) versionId = history.capture(c.rel, { content: null, who, why, op: 'write', replacedBy }).id;
          else noCopy = 'The new note is larger than a note may be (4 MB), so it was not compared: this cannot be undone here.';
        } else {
          const earlier = c.earlier?.kept && c.earlier.hash ? this.blob(c.earlier.hash) : undefined;
          if (earlier && (replacedBy || c.change === 'removed')) versionId = history.capture(c.rel, { content: earlier, who, why, op: 'write', replacedBy }).id;
          else noCopy = c.earlier?.hash === null || (c.now && !c.now.hash) ? 'The note is larger than a note may be (4 MB), so no copy of it was kept: this change cannot be undone here.' : 'Your vault was larger than the vault history\'s limit when the copy was taken, so no copy of this note was kept: this change cannot be undone here.';
        }
      } catch (error) { noCopy = `The earlier version could not be kept (${String((error as Error).message).slice(0, 160)}): this change cannot be undone here.`; versionId = null; }
      if (versionId) captured++;
      let proposalId: string | undefined;
      if (out.length < DIRECT_LIMITS.listed) {
        try { proposalId = this.deps.memory.recordDirect({ path: c.rel, change: c.change, versionId, earlierHash: c.earlier?.hash ?? null, replacedBy, during: turns, by: by.map((t) => author(t, c.rel)), ...(unfinished ? { unfinished: true } : {}), ...(noCopy ? { noCopy } : {}) }).id; } catch { /* the version is kept; the list missed it */ }
      }
      out.push({ path: c.rel, change: c.change, versionId, ...(proposalId ? { proposalId } : {}), during: during.map((t) => t.actionId), by: by.map((t) => t.actionId), ...(unfinished ? { unfinished: true as const } : {}) });
      yield;
    }
    if (captured) { try { history.prune(); } catch { /* held to its limits at the next write */ } }
    // the record: per turn, only the notes its own calls named, by path and count, never text; the basis is the write
    // decision taken when the turn started. A change no turn's calls named is no agent's write, and is not recorded as one.
    const trust = this.deps.trust;
    for (const t of during) {
      const paths = out.filter((c) => c.by.includes(t.actionId)).map((c) => c.path);
      if (!paths.length) continue;
      const areas = paths.map((p) => trust.area(p)), area: VaultArea | 'mixed' = areas.every((a) => JSON.stringify(a) === JSON.stringify(areas[0])) ? areas[0]! : 'mixed';
      try { trust.record({ asked: t.principal, for: t.principal, action: 'write', via: { kind: 'turn', ref: t.actionId }, area, decision: t.decision, paths: paths.slice(0, 20), count: paths.length }); } catch { /* the change happened; it stays listed */ }
    }
    const listed = Math.min(out.length, DIRECT_LIMITS.listed), more = out.length - listed;
    const parts: string[] = [], authors = new Set<string>();
    for (const t of during) {
      const own = out.filter((c) => c.by.length === 1 && c.by[0] === t.actionId).map((c) => c.path);
      if (own.length) { parts.push(`${label(t)} changed ${plural(own.length, 'note')} directly: ${listOf(own)}.`); authors.add(label(t)); }
    }
    const shared = out.filter((c) => c.by.length > 1).map((c) => c.path);
    if (shared.length) { parts.push(`While ${names.join(' and ')} ran at once, ${plural(shared.length, 'note was', 'notes were')} changed directly (which one cannot be told): ${listOf(shared)}.`); for (const n of names) authors.add(n); }
    const unknown = out.filter((c) => !c.by.length).map((c) => c.path);
    if (unknown.length) parts.push(`${plural(unknown.length, 'note')} changed ${unfinished ? `since the turn${together ? 's' : ''} of ${names.join(' and ')} that did not finish (Lattice Aspect stopped before ${together ? 'they' : 'it'} ended)` : `while ${names.join(' and ')} ${together ? 'ran at once' : 'ran'}`}; who changed ${unknown.length === 1 ? 'it' : 'them'} cannot be told: ${listOf(unknown)}.`);
    try {
      this.deps.store?.appendEvent({
        type: 'vault.direct', entityType: 'memory', entityId: `direct:${during[0]!.actionId}`, ...(during[0]!.projectId ? { projectId: during[0]!.projectId } : {}),
        actor: authors.size ? { kind: 'agent', name: [...authors].join(' + ').slice(0, 200) } : { kind: 'system', name: 'Lattice Aspect' },
        summary: `${parts.join(' ')}${more ? ` ${more} more are kept as versions in the vault's history but not listed in Memory review.` : ''}`.slice(0, 1500),
        payload: { count: out.length, listed, during: during.map((t) => t.actionId), together, named: out.filter((c) => c.by.length).length, ...(unfinished ? { unfinished: true } : {}) },
      });
    } catch { /* the history never undoes a change */ }
    return out;
  }

  /**
   * What a look found becomes the shadow, with what changed given to the turns open now (recorded first, in slices); turns
   * left open by an earlier run end here. While the changes are recorded, a note the app itself writes is taken only once
   * the shadow is what the look found (deferred), so it is never listed as a change, and never twice.
   */
  private async settle(idx: ShadowIndex, found: { next: Record<string, Entry>; changes: Change[]; looked: Looked }): Promise<DirectChange[]> {
    // nothing to record (no change, or no turn to give it to): taken at once, with no pause
    if (!found.changes.length || !idx.open.length) { this.apply(idx, found); return []; }
    this.deferred = new Set();
    try {
      const out = await this.recordSliced(found.changes, idx.open);
      this.apply(idx, found);
      return out;
    } finally {
      const deferred = this.deferred;
      this.deferred = undefined;
      for (const raw of deferred ?? []) this.appWrote(raw);
    }
  }

  private apply(idx: ShadowIndex, found: { next: Record<string, Entry>; looked: Looked }): void {
    idx.notes = found.next;
    idx.over = found.looked.over;
    idx.truncated = found.looked.truncated;
    idx.at = new Date(this.now()).toISOString();
    idx.open = idx.open.filter((t) => this.live.has(t.actionId));
    this.sweep(idx);
  }

  /** Copies no note names any more, removed (bounded). */
  private sweep(idx: ShadowIndex): void {
    const keep = new Set(Object.values(idx.notes).filter((e) => e.kept && e.hash).map((e) => `${e.hash}.bin`));
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(this.dir!, 'blobs')); } catch { return; }
    for (const n of names.slice(0, DIRECT_LIMITS.blobs)) if (!keep.has(n)) { try { fs.rmSync(path.join(this.dir!, 'blobs', n), { force: true }); } catch { /* next time */ } }
  }

  private notice(idx: ShadowIndex, who: string): string | undefined {
    const parts: string[] = [];
    if (idx.truncated) parts.push(`Your vault has more than ${DIRECT_LIMITS.notes.toLocaleString('en-US')} notes: Lattice Aspect keeps copies of and compares only the first ${DIRECT_LIMITS.notes.toLocaleString('en-US')}, so a change ${who} makes to another note is not listed for you.`);
    if (idx.over?.notes) parts.push(`Your vault's notes are larger than the vault history's limit (${mb(this.history!.limits.maxBytes)}): ${idx.over.notes} note${idx.over.notes === 1 ? ' has' : 's have'} no copy (${mb(idx.over.bytes)}), so a change ${who} makes to ${idx.over.notes === 1 ? 'it' : 'one of them'} is listed but cannot be undone. Raise the limit in the configuration's "vault": { "history": { "maxBytes" } } to cover them.`);
    return parts.length ? `${parts.join(' ')} The turn runs.` : undefined;
  }

  /**
   * Before a covered agent's turn: settles what happened since the last look (to the turns open now, if any), takes the
   * notes as they are into the shadow and opens this turn. The turn is open only once its record is saved: when the save
   * throws, it was never opened and the caller withdraws direct writes for the turn. Resolves with a sentence when the
   * shadow could not cover every note. Refuses (rejects) when there is no vault or history store to review the turn with,
   * so a turn never runs with direct writes and no shadow.
   *
   * The look runs in slices that give the event loop back (lib/loop-yield.ts; review of 2026-11-10, N2: since the shadow
   * goes when no turn needs it, every first turn after a pause copies every note, about 3.5 s of synchronous work at 2,000
   * notes), so the service answers while it runs; the promise resolves only once the shadow is complete and the turn open,
   * and the caller starts the turn only then. One piece of shadow work at a time (run): an end that comes meanwhile runs
   * after it (a change in between is listed for both), the startup comparison gives way to it, and a note the app itself
   * writes is never listed as a change (it is the shadow's already, or taken as it is).
   */
  begin(input: DirectTurnInput): Promise<{ notice?: string }> {
    return this.run(() => this.beginNow(input));
  }

  private async beginNow(input: DirectTurnInput): Promise<{ notice?: string }> {
    if (this.closed) throw new Error('Lattice Aspect is stopping.');
    if (!this.ready()) throw new Error('Writing the vault needs its history store, which is not set up here.');
    const idx = this.load(), root = this.deps.vault.root, dir = this.dir;
    const decision = this.deps.trust.wholeVaultDecision(input.principal, 'write');
    this.looking = true;
    let opened = false;
    try {
      const found = await this.lookSliced(idx, { keep: true });
      if (this.closed) throw new Error('Lattice Aspect is stopping.');
      if (!this.ready() || this.index !== idx || this.deps.vault.root !== root || this.dir !== dir) throw new Error('The vault or its history store changed or went away while its notes were being copied.');
      await this.settle(idx, found);
      const before = idx.open;
      // the oldest turns past the bound close here, as their own end would close them
      const all = [...before.filter((t) => t.actionId !== input.actionId), { ...input, since: new Date(this.now()).toISOString(), decision }];
      const dropped = all.slice(0, Math.max(0, all.length - DIRECT_LIMITS.open));
      idx.open = all.slice(-DIRECT_LIMITS.open);
      try { this.save(idx); }
      catch (error) { idx.open = before; throw error; }
      opened = true;
      this.live.add(input.actionId);
      for (const t of dropped) { this.live.delete(t.actionId); this.evidence.delete(t.actionId); }
      const notice = this.notice(idx, label(input));
      return notice ? { notice } : {};
    } finally {
      this.looking = false;
      this.wroteDuringLook.clear();
      // with no turn open (this one was not opened), no copy is kept
      if (!opened && this.index === idx && !idx.open.length) { try { await this.dropShadow(); } catch { /* the next drop */ } }
    }
  }

  /** A note as it is now, its copy kept: what the app itself just wrote (appWrote, and a begin's look). undefined: gone. */
  private takeNow(rel: string): Entry | undefined {
    const abs = path.join(this.deps.vault.root!, ...rel.split('/'));
    let st: fs.Stats;
    try { st = fs.statSync(abs); } catch { return undefined; }
    const bytes = st.size <= MAX_NOTE_BYTES ? fs.readFileSync(abs) : undefined, hash = bytes ? sha256Buffer(bytes) : null;
    let kept = false;
    if (bytes && hash) { try { this.keep(hash, bytes); kept = true; } catch { kept = false; } }
    return { path: rel, size: st.size, mtimeMs: st.mtimeMs, hash, kept };
  }

  /**
   * When the turn has ended, however it ended: what changed since the last look, listed and kept; then the turn closes,
   * whatever throws and whether or not the vault can be read now. When the vault cannot be read the change cannot be
   * compared, and the event log says so. The last turn to close drops the shadow. Like a begin, it runs after the shadow
   * work before it, and its look, the recording of what changed and the deletion of the copies run in slices (third review
   * of 2026-11-10, item 8: at 2,000 notes the end held the service for 457 to 509 ms at once; in slices its longest hold
   * was 23 to 27 ms, measured 2026-11-11), so the turn stays open until then; while the service stops, it finishes at once.
   */
  end(actionId: string): Promise<DirectChange[]> {
    return this.run(() => this.endNow(actionId));
  }

  private async endNow(actionId: string): Promise<DirectChange[]> {
    const idx = this.index, turn = idx?.open.find((t) => t.actionId === actionId);
    let out: DirectChange[] = [];
    if (!idx || !turn) { this.live.delete(actionId); this.evidence.delete(actionId); return out; }
    this.looking = true;
    try {
      if (!this.ready()) {
        try { this.deps.store?.appendEvent({ type: 'vault.direct', entityType: 'memory', entityId: `direct:${actionId}`, ...(turn.projectId ? { projectId: turn.projectId } : {}), actor: { kind: 'system', name: 'Lattice Aspect' }, summary: `The notes could not be compared after ${label(turn)}'s turn: the vault or its history store was not available then. What changed during that turn is not listed.`, payload: { count: 0, during: [actionId], compared: false } }); } catch { /* the turn closes either way */ }
        return out;
      }
      const root = this.deps.vault.root, dir = this.dir;
      const found = await this.lookSliced(idx, { keep: idx.open.some((t) => t.actionId !== actionId), finish: true });
      if (!this.ready() || this.index !== idx || this.deps.vault.root !== root || this.dir !== dir) return out;
      out = await this.settle(idx, found);
      return out;
    } catch {
      return out;
    } finally {
      this.looking = false;
      this.wroteDuringLook.clear();
      this.live.delete(actionId);
      this.evidence.delete(actionId);
      // the same index (a drop meanwhile made a new, empty one): the turn closes in it and on disk
      if (this.index === idx) {
        idx.open = idx.open.filter((t) => t.actionId !== actionId);
        try { if (idx.open.length) this.save(idx); else await this.dropShadow(); } catch { /* closed in memory; on disk the next save, or the next start, closes it */ }
      }
    }
  }

  /** Turns open now (the tests and the history read it). */
  open(): string[] { return this.index?.open.map((t) => t.actionId) ?? []; }

  /**
   * At startup (start.ts): turns an earlier run left open (it stopped: a crash, a reboot) are compared now and closed. What
   * changed since is listed as changed since a turn that did not finish, claiming no author. The look runs in slices that
   * give the event loop back (lib/loop-yield.ts), so the service answers meanwhile, and it is bounded: by DIRECT_LIMITS and
   * by limitMs, past which the turns are closed unlisted and the event log says so. It is shadow work like a begin or an
   * end (run): a covered turn that starts meanwhile waits for none of it, since this look gives way to it at once and the
   * begin settles the turns itself. With no turn left open, a shadow an earlier run left is deleted. One at a time;
   * close() stops it without writing.
   */
  settleUnfinished(opts: { limitMs?: number } = {}): Promise<DirectChange[]> {
    this.settling ??= this.run(() => this.settleUnfinishedNow(opts.limitMs ?? STARTUP_SETTLE_MS)).finally(() => { this.settling = undefined; });
    return this.settling;
  }

  /** Stops the startup comparison (the service is stopping). Turns still end as they end. */
  close(): void { this.closed = true; }

  /** Where the startup comparison says it gave up, beside the vault's history store (no note text: turns and a time). */
  private unlistedFile(): string | undefined { const h = this.history; return h ? path.join(h.dir, 'direct-unlisted.json') : undefined; }
  private saveUnlisted(notice: { at: string; sentence: string }): void {
    const file = this.unlistedFile();
    if (file) { try { writeFileAtomic(file, JSON.stringify({ v: 1, ...notice })); } catch { /* the event log still says it */ } }
  }

  /**
   * That the startup comparison gave up (past its time limit, or it failed), for System › Health's Vault row: what changed
   * since a turn that did not finish is not listed in Memory review. Said for UNLISTED_NOTICE_MS after it happened, then no
   * more; a later give-up replaces it. undefined: nothing to say.
   */
  unlisted(): { at: string; sentence: string } | undefined {
    const file = this.unlistedFile();
    if (!file) return undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { v?: unknown; at?: unknown; sentence?: unknown };
      if (raw?.v !== 1 || typeof raw.at !== 'string' || typeof raw.sentence !== 'string') return undefined;
      const at = Date.parse(raw.at);
      return Number.isFinite(at) && this.now() - at < UNLISTED_NOTICE_MS ? { at: raw.at, sentence: raw.sentence.slice(0, 600) } : undefined;
    } catch { return undefined; }
  }

  private async settleUnfinishedNow(limitMs: number): Promise<DirectChange[]> {
    // never inside the caller's own call (the service's start): the first piece of work waits for the loop's next turn
    await nextLoopTurn();
    if (this.closed || !this.ready()) return [];
    const idx = this.load();
    const stale = idx.open.filter((t) => !this.live.has(t.actionId));
    if (!stale.length) { if (!idx.open.length) await this.dropShadow(); return []; }
    const ids = new Set(stale.map((t) => t.actionId)), base = { ...idx.notes }, deadline = this.now() + limitMs, slice = new LoopSlice();
    const steps = this.look(base, { keep: false });
    let looked: Looked | undefined, why: string | undefined;
    try {
      for (;;) {
        // a covered turn waits to begin: it settles these turns itself (its look lists what changed since the last one for
        // every open turn, these included), so this one gives way at once rather than hold it up
        if (this.closed || this.queued > 0) return [];
        const r = steps.next();
        if (r.done) { looked = r.value; break; }
        if (this.now() > deadline) { why = `within ${Math.round(limitMs / 1000)} s of starting`; break; }
        if (slice.due) await slice.pause();
      }
    } catch (error) { why = `(${String((error as Error).message).slice(0, 160)})`; }
    // the service is stopping, or a covered turn waits to begin and will settle them: nothing more to do here
    if (this.closed || this.queued > 0 || this.index !== idx || !idx.open.some((t) => ids.has(t.actionId))) return [];
    const still = idx.open.filter((t) => ids.has(t.actionId));
    let out: DirectChange[] = [];
    if (looked && !why) {
      try {
        // a note the app itself wrote meanwhile (appWrote) is the shadow's already: kept as it left it, not listed again
        const touched = (key: string) => idx.notes[key] !== base[key];
        const next = { ...looked.next };
        for (const key of new Set([...Object.keys(base), ...Object.keys(idx.notes)])) if (touched(key)) { if (idx.notes[key]) next[key] = idx.notes[key]!; else delete next[key]; }
        out = this.record(looked.changes.filter((c) => !touched(keyOf(c.rel))), still);
        idx.notes = next;
        idx.over = looked.over;
        idx.truncated = looked.truncated;
        idx.at = new Date(this.now()).toISOString();
      } catch (error) { why = `(${String((error as Error).message).slice(0, 160)})`; }
    }
    if (why) {
      const sentence = `Lattice Aspect could not compare your notes ${why}, so what changed since the turn${still.length === 1 ? '' : 's'} of ${still.map(label).join(' and ')} that did not finish is not listed.`;
      try { this.deps.store?.appendEvent({ type: 'vault.direct', entityType: 'memory', entityId: `direct:${still[0]!.actionId}`, actor: { kind: 'system', name: 'Lattice Aspect' }, summary: sentence, payload: { count: 0, during: still.map((t) => t.actionId), unfinished: true, compared: false } }); } catch { /* the turns close either way */ }
      // and where the owner looks (review of 2026-11-10): System › Health's Vault row, which turns the status bar's health
      // dot amber, for UNLISTED_NOTICE_MS; kept beside the history store (never in the shadow, which goes now), no note text.
      // What matters first: a row's sentence is cut at 200 characters.
      this.saveUnlisted({ at: new Date(this.now()).toISOString(), sentence: `What changed since the turn${still.length === 1 ? '' : 's'} of ${still.map(label).join(' and ')} that did not finish is not listed in Memory review and cannot be undone there: Lattice Aspect could not compare your notes ${why}.` });
    }
    idx.open = idx.open.filter((t) => !ids.has(t.actionId));
    try { if (idx.open.length) this.save(idx); else await this.dropShadow(); } catch { /* closed in memory; the next save closes it on disk */ }
    return out;
  }

  /**
   * The app itself wrote, restored or recovered a note (VaultService.onWrite): while a covered turn is open, the shadow
   * takes the note as it is now, so the app's own write is never listed as a change during the turn. If the note had been
   * changed since the last look before the app's write replaced it (the newest version kept holds what it replaced), that
   * change is listed first, for the open turns.
   */
  private appWrote(raw: string): void {
    // what a look found is being recorded: taken once the shadow is what it found (settle), bounded as wroteDuringLook is
    if (this.deferred) { if (this.deferred.size < DIRECT_LIMITS.named) this.deferred.add(raw); return; }
    try {
      const idx = this.index ?? (this.ready() ? this.load() : undefined), rel = raw.replace(/\\/g, '/');
      // a begin's look is running with no turn open: the note is taken as it is once the look is done (begin), never
      // listed, whether or not the look read it before this write (bounded: past the bound a note is compared as any
      // other, so at worst the app's own write is listed with no author)
      if (idx && this.looking && !idx.open.length && directNote(rel)) { if (this.wroteDuringLook.size < DIRECT_LIMITS.named) this.wroteDuringLook.set(keyOf(rel), rel); return; }
      if (!idx || !idx.open.length || !this.ready() || !directNote(rel)) return;
      const key = keyOf(rel), base = idx.notes[key], abs = path.join(this.deps.vault.root!, ...rel.split('/'));
      let st: fs.Stats | undefined;
      try { st = fs.statSync(abs); } catch { st = undefined; }
      const bytes = st && st.size <= MAX_NOTE_BYTES ? fs.readFileSync(abs) : undefined, hash = bytes ? sha256Buffer(bytes) : null;
      // the version this very write kept (made since the last look, replaced by what is there now): what it replaced
      const newest = this.history!.versions(rel)[0];
      const fresh = !!newest && newest.at >= (idx.at ?? '') && newest.replacedBy === (st ? hash : null);
      const replaced = fresh ? (newest!.existed ? newest!.hash : null) : undefined;
      if (replaced !== undefined && (!base || base.hash !== null) && replaced !== (base?.hash ?? null)) {
        const between: Entry | undefined = replaced ? { path: rel, size: newest!.size, mtimeMs: 0, hash: replaced, kept: false } : undefined;
        const change: Change = !base ? { rel, change: 'created', now: between } : !between ? { rel, change: 'removed', earlier: base } : { rel, change: 'changed', earlier: base, now: between };
        this.record([change], idx.open);
      }
      if (!st) delete idx.notes[key];
      else {
        let kept = false;
        if (bytes && hash) { try { this.keep(hash, bytes); kept = true; } catch { kept = false; } }
        idx.notes[key] = { path: rel, size: st.size, mtimeMs: st.mtimeMs, hash, kept };
      }
      this.save(idx);
    } catch { /* the next look takes the note as it is */ }
  }

  /**
   * Local Strata's way to a note (its file tools run in the app): the note's text, and the vault's one write, which keeps
   * the version it replaces; each write is decided as "write" for the turn's agent with the grants as they stand, listed
   * in Memory review at once as its own change (its own tool made it) and recorded. Never a dot-folder, a file that is not
   * a note or a credential-like name.
   */
  noteWriter(turn: DirectTurnInput): VaultNoteWriter | undefined {
    if (!this.ready()) return undefined;
    const { vault, trust, memory } = this.deps, name = label(turn);
    const who: VaultWho = { kind: 'agent', via: 'direct-write', id: turn.sessionId, runtime: turn.runtime, action: turn.actionId };
    const ref = { id: turn.sessionId, runtime: turn.runtime, title: turn.title.slice(0, 120), actionId: turn.actionId };
    const via = { kind: 'turn' as const, ref: turn.actionId };
    const notNote = (rel: string) => `${rel} is not a note Lattice Aspect lets an agent change (never .obsidian, .git, .trash, a dot-folder, a file that is not a note, or a name that looks like it holds credentials).`;
    // the whole of what a write is held to, before a byte of the note is read (review of another branch, 2026-11-10): the
    // name rules on the path as asked and on the real path it resolves to (a short name such as OBSIDI~1 is the folder it
    // stands for; a stream such as note:s.md is no note), then the write decided for this agent with the grants as they stand
    const check = (rel: string): { ok: true; rel: string; area: VaultArea; decision: Decision } | { ok: false; message: string } => {
      if (!directNote(rel)) return { ok: false, message: notNote(rel) };
      const t = vault.writeTarget(rel);
      if ('ok' in t) return { ok: false, message: t.message };
      if (!directNote(t.rel)) return { ok: false, message: notNote(rel) };
      const { area, decision } = trust.vault({ principal: turn.principal, path: t.rel, action: 'write' });
      if (!decision.allow) {
        try { trust.record({ asked: turn.principal, for: turn.principal, action: 'write', via, area, decision, paths: [t.rel] }); } catch { /* the refusal is what matters */ }
        return { ok: false, message: decision.reason };
      }
      return { ok: true, rel: t.rel, area, decision };
    };
    return {
      root: vault.root!,
      check: (rel) => { const c = check(rel); return c.ok ? { ok: true, rel: c.rel } : c; },
      // only a note the write would be allowed to change is read, by its real path
      read: (rel) => { const c = check(rel); if (!c.ok) return undefined; try { const n = vault.readNote(who, c.rel); return { text: n.raw, hash: n.hash }; } catch { return undefined; } },
      write: (asked, content, baseHash) => {
        const c = check(asked);
        if (!c.ok) return { ok: false, message: c.message };
        const { rel, area, decision } = c;
        const r = vault.write(who, { path: rel, content, baseHash, why: `Changed directly by ${name}`, makeParents: true });
        if (!r.ok) return { ok: false, message: r.message };
        if (r.versionId) { try { memory.recordDirect({ path: r.path, change: r.created ? 'created' : 'changed', versionId: r.versionId, earlierHash: baseHash, replacedBy: r.hash, during: [ref], by: [ref] }); } catch { /* the version is kept */ } }
        try { trust.record({ asked: turn.principal, for: turn.principal, action: 'write', via, area, decision, paths: [r.path], bytes: r.size }); } catch { /* the change happened; it stays listed */ }
        try { this.deps.store?.appendEvent({ type: 'vault.direct', entityType: 'memory', entityId: `direct:${turn.actionId}`, ...(turn.projectId ? { projectId: turn.projectId } : {}), actor: { kind: 'agent', name }, summary: `${name} ${r.created ? 'created' : 'changed'} a note directly: ${r.path}.`, payload: { count: 1, listed: 1, during: [turn.actionId], together: false, named: 1 } }); } catch { /* the history never undoes a change */ }
        return { ok: true, path: r.path, created: r.created };
      },
    };
  }
}
