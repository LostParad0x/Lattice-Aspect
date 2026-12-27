import fs from 'node:fs';
import path from 'node:path';
import { isInside, looksLikeSecretPath, resolveInRoots } from '../../lib/paths.js';
import { diffBlocks, diffLines, diffStats } from '../../../shared/vault-changes.js';
import type { ManagedEvent, RepositoryEvidence } from '../../../shared/unified.js';

/**
 * A file change read from the project itself (2026-12-01, after one real turn on each runtime: Gemini's edit_file records
 * only its Path, Hermes' patch only names its files, OpenCode keeps only paths, so their rows had no diff, their chips no
 * counts and the work view's Lines column was empty). When an edit's record carries no lines, the service reads what the
 * step did from the project folder and records it as one more event for the same call (kind `change`, detail
 * `projectEvidence`), which the conversation reads like any runtime's own diff (client/src/agents/work.ts): one place for
 * every runtime, no runtime's own code.
 *
 * What a step's lines are compared against, its "before", first found first:
 * - the file's text as this turn last saw it: after an earlier read of it (a read step's completion) or an earlier edit;
 * - its text in HEAD, when the turn began with the file clean (the turn's "before" repository evidence lists every file that
 *   was not, service.ts repositoryEvidence);
 * - its text when this step started (the step's own started event), for a file that already had changes when the turn began;
 * - nothing, said as such: a file the repository does not hold and that was not there as a change when the turn began is
 *   new (every line added); one that cannot be told (a folder that is not a Git repository, a file ignored by Git, a file
 *   with changes from before the turn that no step showed) is "unseen", and no lines are invented for it.
 * "After" is the file's text when the step's end is observed. Two edits of one file that end before either end is observed
 * read as one change; the row says the lines came from the project.
 *
 * Bounds: text files only (no NUL byte in the first 8 kB), at most FILE_MAX bytes a file and TURN_MAX kept in memory a turn,
 * FILES_MAX files, nothing outside the agent's folder (lib/paths.ts resolveInRoots, so a link out of it is not followed),
 * nothing that looks like a secret's file and nothing under the closed folders (the app's own data). The diff a record keeps
 * is at most DIFF_MAX characters (an event's detail is kept whole under 16,000, service.ts event). Git runs on the host with
 * the settings of lib/git-safety (git-broker.ts hostGitRead): a blob read and an ignore check, each with a time limit.
 */
export const FILE_MAX = 256 * 1024, TURN_MAX = 4 * 1024 * 1024, FILES_MAX = 64, DIFF_MAX = 6000;

/** One file's change as the record keeps it. base: what it was compared against (above); diff: its hunks as a unified
 * diff (headers left out), cut when longer than DIFF_MAX; added and removed: its whole counts, also when the diff was cut. */
export interface ProjectDiff { path: string; base: 'seen' | 'head' | 'step-start' | 'new' | 'unseen'; diff?: string; added?: number; removed?: number; cut?: true; skipped?: 'binary' | 'too-large' | 'unreadable' | 'gone' }

type EventLike = Pick<ManagedEvent, 'kind' | 'itemId' | 'detail' | 'text'>;
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string' && !!p.trim()) : []);
/** agy's tool_info parameters that name a file. */
const AGY_FILE = ['Path', 'AbsolutePath', 'TargetFile', 'File'];
const EDIT_NAME = /write|replace|edit|patch|sed_file|notebook_edit|apply_patch/i;
const READ_NAME = /^(read|read_file|view_file|readfile|view)$/i;
/** Strata's inputs are cut at 400 characters and an ellipsis (local.ts): a text so cut does not hold the whole change. */
const strataCut = (v: unknown) => typeof v === 'string' && v.length === 401 && v.endsWith('…');

/**
 * What one event says about the files a call works on, for every runtime's shape (the adapters' records, client
 * work.ts's module comment): the files it reads or changes, whether it changes them, its phase, whether it failed, and
 * whether its record already holds the change's lines (then nothing is read from the project for it).
 */
export function fileCall(e: EventLike): { paths: string[]; edit: boolean; read: boolean; phase?: string; failed: boolean; lines: boolean } | undefined {
  const d = obj(e.detail);
  if (!d || (e.kind !== 'tool' && e.kind !== 'change') || d.projectEvidence) return undefined;
  const phase = typeof d.phase === 'string' ? d.phase : undefined;
  const failed = d.error === true || phase === 'failed' || d.ok === false || d.refused === true;
  // Codex: its file change carries its diff
  if (d.type === 'fileChange') return { paths: (Array.isArray(d.changes) ? d.changes : []).map((c) => String(obj(c)?.path ?? '')).filter(Boolean), edit: true, read: false, phase, failed, lines: true };
  if (typeof d.type === 'string') return undefined;
  // Claude Code: its arguments carry the change (Edit's strings, Write's content)
  if (typeof d.name === 'string') {
    const a = obj(d.arguments) ?? {}, file = [a.file_path, a.notebook_path, a.path].find((v): v is string => typeof v === 'string' && !!v);
    if (!file) return undefined;
    const edit = /^(edit|multiedit|write|notebookedit)$/i.test(d.name), read = /^read$/i.test(d.name);
    return edit || read ? { paths: [file], edit, read, phase, failed, lines: edit } : undefined;
  }
  const tool = typeof d.tool === 'string' ? d.tool : '';
  // agy: the tool's name and its Path; it records no change's text
  const info = obj(d.info);
  if (info || typeof d.stepType === 'string') {
    const p = obj(info?.parameters) ?? {}, file = AGY_FILE.map((k) => p[k]).find((v): v is string => typeof v === 'string' && !!v);
    if (!file) return undefined;
    const edit = e.kind === 'change' || EDIT_NAME.test(tool), read = !edit && READ_NAME.test(tool);
    return edit || read ? { paths: [file], edit, read, phase, failed, lines: false } : undefined;
  }
  // Local · Strata: its input (each text cut at 400) and its path
  const input = obj(d.input);
  if (input || typeof d.ok === 'boolean') {
    const file = [input?.path, input?.file_path, d.path].find((v): v is string => typeof v === 'string' && !!v);
    if (!file) return undefined;
    const edit = e.kind === 'change' || EDIT_NAME.test(tool), read = !edit && READ_NAME.test(tool);
    const texts = [input?.old_string, input?.new_string, input?.old_text, input?.new_text, input?.content];
    const lines = edit && texts.some((t) => typeof t === 'string') && !texts.some(strataCut);
    return edit || read ? { paths: [file], edit, read, phase, failed, lines } : undefined;
  }
  // the ACP runtimes (Grok, Hermes) and OpenCode: the kind they state and the paths they name; a diff when they give one
  const kind = typeof d.toolKind === 'string' ? d.toolKind : '';
  const paths = strs(d.paths);
  if (!paths.length) return undefined;
  const edit = e.kind === 'change' || ['edit', 'delete', 'move'].includes(kind), read = kind === 'read';
  const diffs = Array.isArray(d.diffs) ? d.diffs.map(obj).filter(Boolean) as Record<string, unknown>[] : [];
  const lines = edit && diffs.length > 0 && diffs.every((x) => x.cut !== true);
  return edit || read ? { paths, edit, read, phase, failed, lines } : undefined;
}

/** A unified diff's hunks (headers left out) for two texts, with their whole counts; cut to DIFF_MAX characters. */
export function unifiedOf(before: string, after: string, max = DIFF_MAX): { diff: string; added: number; removed: number; cut?: true } {
  const rows = diffLines(before, after);
  const { added, removed } = diffStats(rows);
  let out = '', cut = false;
  for (const block of diffBlocks(rows, 3)) {
    if (block.t === 'gap') continue;
    const first = block.rows[0]!, a = first.a ?? (first.b ?? 1), b = first.b ?? (first.a ?? 1);
    const na = block.rows.filter((r) => r.t !== 'add').length, nb = block.rows.filter((r) => r.t !== 'del').length;
    const text = `@@ -${a},${na} +${b},${nb} @@\n${block.rows.map((r) => `${r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}${r.s}`).join('\n')}\n`;
    if (out.length + text.length > max) { cut = true; out += text.slice(0, Math.max(0, max - out.length)).replace(/[^\n]*$/, ''); break; }
    out += text;
  }
  return { diff: out, added, removed, ...(cut ? { cut: true as const } : {}) };
}

/** A file's text as evidence may keep it: inside the folder, not a secret's, not closed, a plain file, text, bounded. */
type Read = { text: string } | { skipped: NonNullable<ProjectDiff['skipped']> };

/** The host Git a turn's evidence asks (git-broker.ts hostGitRead), as a function so tests and non-Git folders need none. */
export type GitRead = (cwd: string, argv: string[], maxBytes: number) => Promise<{ code: number | null; out: Buffer }>;

export interface TurnEvidenceOptions {
  /** The agent's folder: nothing outside it is read. */
  cwd: string;
  /** Folders inside it that are closed (the app's own data when it works on its own checkout). */
  closed?: readonly string[];
  /** The turn's "before" repository evidence, once taken (service.ts: the action's evidence.before). */
  before?: () => RepositoryEvidence | undefined;
  git?: GitRead;
  /** Where the evidence goes: one event for the call, as a runtime's own event would. */
  emit: (event: Omit<ManagedEvent, 'seq' | 'id' | 'sessionId' | 'actionId' | 'generation' | 'observedAt'>) => void;
}

/**
 * One managed turn's project evidence (above). observe() takes each of the turn's events as the adapter reports it, in
 * order and at once (it reads a file only when a read or an edit names one); settle() at the turn's end waits for what is
 * still being worked out and looks once more at the files of edits that only ever started, recording any that took effect
 * (`tookEffect`). Nothing is kept after the turn.
 */
export class TurnEvidence {
  private seen = new Map<string, string>();
  private stepStart = new Map<string, Map<string, string>>();
  private open = new Map<string, { item: string; paths: string[]; tool: string }>();
  private kept = 0;
  private jobs = new Set<Promise<void>>();
  private done = false;
  constructor(private readonly o: TurnEvidenceOptions) {}

  /** The file a call names, resolved inside the agent's folder, or undefined. */
  private place(p: string): string | undefined {
    try {
      const abs = path.resolve(this.o.cwd, p);
      if (looksLikeSecretPath(abs)) return undefined;
      const real = resolveInRoots(abs, [this.o.cwd]);
      if (this.o.closed?.some((c) => isInside(c, real))) return undefined;
      return real;
    } catch { return undefined; }
  }
  private key = (real: string) => (process.platform === 'win32' ? real.toLowerCase() : real);
  private read(real: string): Read {
    try {
      const st = fs.statSync(real);
      if (!st.isFile()) return { skipped: 'unreadable' };
      if (st.size > FILE_MAX) return { skipped: 'too-large' };
      const buf = fs.readFileSync(real);
      if (buf.subarray(0, 8192).includes(0)) return { skipped: 'binary' };
      return { text: buf.toString('utf8') };
    } catch (error) { return { skipped: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unreadable' }; }
  }
  private remember(map: Map<string, string>, k: string, text: string) {
    const had = map.get(k);
    if (had === undefined && (map.size >= FILES_MAX || this.kept + text.length > TURN_MAX)) return;
    this.kept += text.length - (had?.length ?? 0);
    map.set(k, text);
  }

  observe(e: EventLike): void {
    if (this.done) return;
    const call = fileCall(e);
    if (!call || !e.itemId) return;
    const item = e.itemId;
    const places = call.paths.slice(0, 32).map((p) => ({ named: p, real: this.place(p) })).filter((x): x is { named: string; real: string } => !!x.real);
    if (!places.length) return;
    const ended = call.phase === 'completed' || call.phase === 'failed';
    // a read shows the agent the file as it is now: what a later edit of it is compared against
    if (call.read) { if (ended && !call.failed) for (const p of places) { const r = this.read(p.real); if ('text' in r) this.remember(this.seen, this.key(p.real), r.text); } return; }
    if (!call.edit) return;
    if (!ended) {
      // the file as this step began: kept for a file that already had changes when the turn began (above)
      const at = this.stepStart.get(item) ?? new Map<string, string>();
      for (const p of places) if (!at.has(this.key(p.real))) { const r = this.read(p.real); if ('text' in r) this.remember(at, this.key(p.real), r.text); }
      if (at.size && this.stepStart.size < 200) this.stepStart.set(item, at);
      if (!call.lines && this.open.size < 200) this.open.set(item, { item, paths: places.map((p) => p.named), tool: typeof obj(e.detail)?.tool === 'string' ? String(obj(e.detail)!.tool) : e.text ?? '' });
      return;
    }
    this.open.delete(item);
    // its record carries the change, or it failed: nothing from the project, but what the file is now is what comes next
    if (call.lines || call.failed) { for (const p of places) { const r = this.read(p.real); if ('text' in r) this.remember(this.seen, this.key(p.real), r.text); } this.stepStart.delete(item); return; }
    this.record(item, places, false);
  }

  /** Reads each file now (after), works out its before (above) and records the call's evidence, or nothing when no file changed. */
  private record(item: string, places: Array<{ named: string; real: string }>, tookEffect: boolean): void {
    const now = places.map((p) => ({ ...p, after: this.read(p.real), prior: this.seen.get(this.key(p.real)), start: this.stepStart.get(item)?.get(this.key(p.real)) }));
    for (const p of now) if ('text' in p.after) this.remember(this.seen, this.key(p.real), p.after.text);
    this.stepStart.delete(item);
    const job = (async () => {
      const diffs: ProjectDiff[] = [];
      for (const p of now) {
        // a file that is gone now was deleted: every line it had is removed, when what it had is known
        const gone = 'skipped' in p.after && p.after.skipped === 'gone';
        if ('skipped' in p.after && !gone) { diffs.push({ path: p.named, base: 'unseen', skipped: p.after.skipped }); continue; }
        const after = 'text' in p.after ? p.after.text : '';
        const before = await this.beforeOf(p.real, p.prior, p.start);
        if (before.text === undefined) { if (!gone) diffs.push({ path: p.named, base: before.base, ...(before.skipped ? { skipped: before.skipped } : {}) }); continue; }
        // a step that changed nothing in the file adds nothing to say
        if (before.text.replace(/\r\n/g, '\n') === after.replace(/\r\n/g, '\n')) continue;
        diffs.push({ path: p.named, base: before.base, ...unifiedOf(before.text, after), ...(gone ? { skipped: 'gone' as const } : {}) });
      }
      // only what the project shows: a file that changed, or one whose lines cannot be shown (binary, too large, unseen)
      if (!diffs.length || this.done) return;
      this.o.emit({ kind: 'change', text: 'Lines read from the project', itemId: item, sourceId: `${item}:project-evidence${tookEffect ? ':end' : ''}`,
        detail: { phase: 'completed', projectEvidence: true, ...(tookEffect ? { tookEffect: true } : {}), projectDiffs: fitted(diffs) } });
    })().catch(() => undefined);
    this.jobs.add(job); void job.finally(() => this.jobs.delete(job));
  }

  /** The text a file is compared against (above), and which kind it is. */
  private async beforeOf(real: string, prior: string | undefined, start: string | undefined): Promise<{ base: ProjectDiff['base']; text?: string; skipped?: ProjectDiff['skipped'] }> {
    if (prior !== undefined) return { base: 'seen', text: prior };
    const ev = this.o.before?.();
    const repo = ev && !ev.unavailable && ev.head ? ev : undefined;
    const root = repo ? (() => { try { return fs.realpathSync.native(repo.root); } catch { return repo.root; } })() : undefined;
    const rel = root ? path.relative(root, real).split(path.sep).join('/') : undefined;
    const dirtyAtStart = !!repo && !!rel && (repo.files.some((f) => { const fp = f.path.replace(/\\/g, '/').toLowerCase(), r = rel.toLowerCase(); return fp === r || fp.endsWith(`/${r}`); }) || !!repo.truncated || (repo.dirty ?? 0) > repo.files.length);
    if (repo && rel && !rel.startsWith('..') && !dirtyAtStart && this.o.git) {
      const blob = await this.o.git(root!, ['cat-file', 'blob', `HEAD:./${rel}`], FILE_MAX + 1).catch(() => undefined);
      if (blob?.code === 0) {
        if (blob.out.length > FILE_MAX) return { base: 'head', skipped: 'too-large' };
        if (blob.out.subarray(0, 8192).includes(0)) return { base: 'head', skipped: 'binary' };
        return { base: 'head', text: blob.out.toString('utf8') };
      }
      // not in HEAD and no change of it when the turn began: new, unless Git ignores it (then it may have been there)
      const ignored = await this.o.git(root!, ['check-ignore', '-q', '--', rel], 0).catch(() => undefined);
      if (blob && ignored?.code === 1) return { base: 'new', text: '' };
    }
    if (start !== undefined) return { base: 'step-start', text: start };
    return { base: 'unseen' };
  }

  /**
   * The turn has ended: what is still being worked out is waited for (at most ms), and each edit that only ever started is
   * looked at once more; one whose files changed is recorded with tookEffect, so the conversation draws it as done.
   */
  /** Whether settle has anything to wait for or look at (the turn's end awaits it only then). */
  get busy(): boolean { return !this.done && (this.jobs.size > 0 || this.open.size > 0); }
  async settle(ms = 3000): Promise<void> {
    if (this.done) return;
    for (const o of this.open.values()) {
      const places = o.paths.map((p) => ({ named: p, real: this.place(p) })).filter((x): x is { named: string; real: string } => !!x.real);
      if (places.length) this.record(o.item, places, true);
    }
    this.open.clear();
    const all = Promise.allSettled([...this.jobs]);
    await Promise.race([all, new Promise((r) => setTimeout(r, ms).unref?.())]);
    this.done = true;
    this.seen.clear(); this.stepStart.clear(); this.kept = 0;
  }
}

/** The diffs as one event keeps them: DIFF_MAX characters in all, a diff past that cut (its counts stay whole). */
function fitted(diffs: ProjectDiff[]): ProjectDiff[] {
  let room = DIFF_MAX;
  return diffs.slice(0, 16).map((d) => {
    if (d.diff === undefined) return d;
    if (d.diff.length <= room) { room -= d.diff.length; return d; }
    const kept = d.diff.slice(0, Math.max(0, room)).replace(/[^\n]*$/, ''); room = 0;
    return { ...d, diff: kept, cut: true as const };
  });
}

