import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store.js';
import { coded } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import {
  DROP_FILE_SUFFIX, DROP_FOLDER_EVERY_MS, DROP_FOLDER_LIMITS, DROP_FOLDER_SETTLE_MS, DROP_RESULT_FORMAT, DROP_RESULT_SUFFIX, DROP_RESULT_VERSION,
  DROP_SUBFOLDERS, DROP_WRITING_RE, type DropFolderPass, type DropFolderStatus, type DropPassFile, type DropResult,
} from '../../shared/issues-drop-folder.js';
import { fileImportsFor, type DroppedImport } from './import-issues.js';
import type { IssueNotice } from './notices.js';
import type { IssueService } from './service.js';

/**
 * The issues drop folder (2026-11-20; the owner: "Yes, build it"; shared/issues-drop-folder.ts has the format and the limits,
 * docs/issues/MAINTAINERS.md "The issues drop folder" the rules). A session on this PC that is not inside the app cannot
 * write into it (every change needs the page key, which agents never read), so it leaves a `*.aos-issues.json` file in a
 * per-user folder and this service files the new items itself, through the issue import (import-issues.ts `dropped`): the
 * same validator, preview, ledger and create, the drop folder as the submitting principal, the file's author a claim.
 *
 * It exists only while the issues module is on, and reads only while its own switch is on ("issues": { "dropFolder" } in
 * data/config.json, on by default) and the folder is this copy's: the service on the app's own data folder reads the
 * default folder, any other copy (a stand-in, a trial copy) only a folder AOS_ISSUES_INBOX names for it, so it never takes
 * the owner's files. Off, nothing is read and the folder is left as it is.
 *
 * A pass (at the module's start on the real service, every DROP_FOLDER_EVERY_MS, once more just after a file that was still
 * settling would have settled, and on POST /api/issues/drop-folder) is:
 *  - cheap: one listing of the folder; nothing else is read, written or listed when nothing is there to take;
 *  - careful about what it reads: only regular files directly in the folder whose names end .aos-issues.json; folders,
 *    links and junctions are never followed (counted and left alone), names ending .tmp or .part are being written, other
 *    files are left alone and counted; a file is taken only once it is complete, its size and time the same as at the
 *    previous pass, or older than DROP_FOLDER_SETTLE_MS;
 *  - safe across a crash: a file is first claimed by an atomic rename into done/ (`.taking-<final name>`), so a file another
 *    program still holds is left in place with nothing done; then filed, then its result written whole (writeJsonAtomic),
 *    then renamed to its final, time-stamped name in done/ or refused/. A crash anywhere leaves the claim, which the next
 *    start's first pass finishes; the import's own ledger keyed by project and ref means nothing is filed twice;
 *  - bounded: DROP_FOLDER_LIMITS.filesPerPass files a pass and issuesPerDay issues a day (a file whose new items would pass
 *    the day's limit waits in place, whole, and a notice says so once); result pairs beyond keepResults are deleted, newest
 *    kept, in each of done/ and refused/, after a file was moved there.
 *
 * Beyond filing new issues and the blocking links their items name (`blockedBy`, 2026-11-21, made by the import, which links
 * only issues it files in the same pass), nothing here updates, transitions, links, attaches, verifies, builds, installs,
 * sends or starts anything.
 */

export interface DropFolderDeps {
  issues: IssueService;
  /** This service's data folder: today's count and the last pass that took a file are kept in data/issues/drop-folder.json. */
  dataDir: string;
  /** The drop folder (config.paths.issuesInbox). */
  folder: string;
  from: 'default' | 'environment';
  /** Why this copy does not read the folder at all, when it does not (another data folder on the shared default). */
  notOurs?: string;
  /** The switch, read at every pass and status. */
  enabled: () => boolean;
  /** The feature's notices (issues/notices.ts' shape); absent while the notifications module is off. */
  notify?: (due: IssueNotice[]) => void;
  now?: () => number;
  /** Tests: smaller limits than DROP_FOLDER_LIMITS, and a shorter settling time. */
  limits?: Partial<Pick<typeof DROP_FOLDER_LIMITS, 'filesPerPass' | 'issuesPerDay' | 'keepResults' | 'scan'>>;
  settleMs?: number;
  /** Tests: called after each item is filed (to stand for a crash between two creates), and before a file is moved to its
   * final name (a crash after its result was written). A throw from either leaves the claim for the next start. */
  faults?: { afterItem?: (ref: string) => void; beforeMove?: (file: string) => void };
}

interface Kept { version: 1; day: string; created: number; lastTaken?: DropFolderPass }
type Tally = Omit<DropFolderPass, 'id' | 'trigger' | 'startedAt' | 'endedAt'>;

const STATE_FILE = 'drop-folder.json';
const CLAIM = '.taking-';
/** Names this code gives: a time stamp, the writer's name made safe, then the suffix. Only these are ever deleted. */
const KEPT_NAME = /^\d{8}-\d{6}-[A-Za-z0-9._-]+?(\.aos-issues\.json|\.result\.json)$/;
const pad = (n: number) => String(n).padStart(2, '0');
/** The PC's own calendar day: what "a day" of the limit is. */
export const dayOf = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const stampOf = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const isLocked = (code: string | undefined) => code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';

/** A dropped name's stem as this code keeps it: letters, digits and ._- only, no leading dots, at most 100 characters. */
export function safeStem(name: string): string {
  const stem = name.toLowerCase().endsWith(DROP_FILE_SUFFIX) ? name.slice(0, -DROP_FILE_SUFFIX.length) : name;
  return stem.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').replace(/-{2,}/g, '-').slice(0, 100).replace(/[.-]+$/, '') || 'issues';
}

export class IssuesDropFolder {
  readonly done: string;
  readonly refused: string;
  private timer?: NodeJS.Timeout;
  private followUp?: NodeJS.Timeout;
  private stopped = false;
  private running?: Promise<DropFolderPass>;
  private lastPass?: DropFolderPass;
  private kept: Kept;
  /** Each candidate's size and time at the previous pass: unchanged since then means complete. */
  private readonly seen = new Map<string, { size: number; mtimeMs: number }>();
  /** Files that did not fit today's limit (by name, size and time): not claimed again until the day turns or room grows. */
  private readonly overLimit = new Map<string, { size: number; mtimeMs: number; fresh: number; day: string }>();
  /** Whether the claims a crash left in done/ have been looked for (once, at the first pass). */
  private recovered = false;

  constructor(private readonly deps: DropFolderDeps) {
    this.done = path.join(deps.folder, DROP_SUBFOLDERS.done);
    this.refused = path.join(deps.folder, DROP_SUBFOLDERS.refused);
    this.kept = { version: 1, day: dayOf(this.now()), created: 0 };
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile(), 'utf8')) as Partial<Kept>;
      if (raw && raw.version === 1 && typeof raw.day === 'string' && typeof raw.created === 'number') this.kept = { version: 1, day: raw.day, created: Math.max(0, Math.floor(raw.created)), ...(raw.lastTaken && typeof raw.lastTaken.id === 'string' ? { lastTaken: raw.lastTaken } : {}) };
    } catch { /* none yet, or unreadable: today starts at none, and the next file taken writes it again */ }
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private stateFile(): string { return path.join(this.deps.dataDir, 'issues', STATE_FILE); }
  private limit<K extends 'filesPerPass' | 'issuesPerDay' | 'keepResults' | 'scan'>(k: K): number { return this.deps.limits?.[k] ?? DROP_FOLDER_LIMITS[k]; }
  private settleMs(): number { return this.deps.settleMs ?? DROP_FOLDER_SETTLE_MS; }
  /** Today's count, started again when the day turns. */
  private today(): Kept {
    const day = dayOf(this.now());
    if (this.kept.day !== day) this.kept = { ...this.kept, day, created: 0 };
    return this.kept;
  }

  /** Why nothing is read now, when nothing is. */
  private offWhy(): string | undefined {
    if (!this.deps.enabled()) return 'The issues drop folder is switched off: nothing is read and the folder is left as it is. Turn it on in Settings › Issues and Releases.';
    return this.deps.notOurs;
  }

  status(): DropFolderStatus {
    const why = this.offWhy(), t = this.today();
    return {
      on: this.deps.enabled(), reads: !why, ...(why ? { why } : {}),
      folder: this.deps.folder, done: this.done, refused: this.refused, from: this.deps.from,
      everyMs: this.timer && !why ? DROP_FOLDER_EVERY_MS : null, settleMs: this.settleMs(),
      limits: { filesPerPass: this.limit('filesPerPass'), issuesPerDay: this.limit('issuesPerDay'), issuesPerFile: DROP_FOLDER_LIMITS.issuesPerFile, fileBytes: DROP_FOLDER_LIMITS.fileBytes, keepResults: this.limit('keepResults') },
      today: { day: t.day, created: t.created, limit: this.limit('issuesPerDay') },
      running: !!this.running,
      ...(this.lastPass ? { lastPass: this.lastPass } : {}), ...(this.kept.lastTaken ? { lastTaken: this.kept.lastTaken } : {}),
    };
  }

  /** The real service only: a pass now, then one every DROP_FOLDER_EVERY_MS. Each tick reads nothing while it is off. */
  start(): void {
    this.tick('start');
    this.timer = setInterval(() => this.tick('timer'), DROP_FOLDER_EVERY_MS);
    this.timer.unref?.();
  }
  /** The service stops: no more timers; a pass in flight ends after the file it is on. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.followUp) clearTimeout(this.followUp);
    this.timer = undefined; this.followUp = undefined;
  }
  private tick(trigger: DropFolderPass['trigger']): void {
    if (this.stopped || this.offWhy()) return;
    void this.run(trigger).catch((error) => { if (!this.stopped) console.warn(`[issues] reading the issues drop folder failed: ${(error as Error).message}`); });
  }

  /** One pass (a second request while one runs gets that one). Refused, with nothing read, while it is off. */
  run(trigger: DropFolderPass['trigger'] = 'request'): Promise<DropFolderPass> {
    if (this.stopped) return Promise.reject(coded('Lattice Aspect is stopping; nothing was read.', 'UNAVAILABLE'));
    const why = this.offWhy();
    if (why) return Promise.reject(coded(why, 'CONFLICT'));
    if (!this.running) this.running = Promise.resolve().then(() => this.pass(trigger)).finally(() => { this.running = undefined; });
    return this.running;
  }

  // ------------------------------------------------------------ the pass

  /** A real folder (never a link or a junction), made when missing. Returns why not, when it is not one. */
  private realFolder(dir: string): string | undefined {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (error) { return `${dir} could not be made (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`; }
    let st: fs.Stats;
    try { st = fs.lstatSync(dir); } catch (error) { return `${dir} could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`; }
    if (st.isSymbolicLink() || !st.isDirectory()) return `${dir} is a link or not a folder, so it is not used: the drop folder and its done and refused folders must be real folders`;
    return undefined;
  }

  private async pass(trigger: DropFolderPass['trigger']): Promise<DropFolderPass> {
    const startedAt = new Date(this.now()).toISOString();
    const tally: Tally = { files: [], created: 0, waiting: { settling: 0, perPass: 0, dailyLimit: 0, locked: 0 }, writing: 0, unknown: 0, notRegular: 0, problems: [] };
    const problem = (text: string) => { if (tally.problems.length < DROP_FOLDER_LIMITS.listed) tally.problems.push(text.slice(0, 400)); };
    const finish = (): DropFolderPass => {
      const pass: DropFolderPass = { id: newId('drp'), trigger, startedAt, endedAt: new Date(this.now()).toISOString(), ...tally };
      this.lastPass = pass;
      if (tally.files.length) { this.kept.lastTaken = pass; this.save(); }
      return pass;
    };
    for (const dir of [this.deps.folder, this.done, this.refused]) {
      const why = this.realFolder(dir);
      if (why) { problem(`${why}. Nothing was read.`); return finish(); }
    }
    // the claims a crash left (once, at the first pass of this process): finished before anything new
    if (!this.recovered) {
      this.recovered = true;
      let claims: string[] = [];
      try { claims = fs.readdirSync(this.done).filter((n) => n.startsWith(CLAIM)).slice(0, this.limit('filesPerPass')); } catch { /* read again next start */ }
      for (const c of claims) {
        if (this.stopped) break;
        let st: fs.Stats;
        try { st = fs.lstatSync(path.join(this.done, c)); } catch { continue; }
        if (!st.isFile()) continue;
        await this.finishClaim(path.join(this.done, c), c.slice(CLAIM.length), c.slice(CLAIM.length), tally, problem);
      }
    }

    // the one listing of the folder
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(this.deps.folder, { withFileTypes: true }); } catch (error) { problem(`The drop folder could not be listed (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`); return finish(); }
    const now = this.now(), candidates: Array<{ name: string; st: fs.Stats }> = [];
    const present = new Set<string>();
    for (const e of entries) {
      if (e.name === DROP_SUBFOLDERS.done || e.name === DROP_SUBFOLDERS.refused) continue;
      // a name with a separator cannot come from a listing; refused anyway, so nothing is ever read outside the folder
      if (e.name.includes('/') || e.name.includes('\\') || e.name === '.' || e.name === '..') { tally.notRegular++; continue; }
      if (!e.isFile() || e.isSymbolicLink()) { tally.notRegular++; continue; }
      if (DROP_WRITING_RE.test(e.name)) { tally.writing++; continue; }
      if (!e.name.toLowerCase().endsWith(DROP_FILE_SUFFIX) || e.name.startsWith(CLAIM)) { tally.unknown++; continue; }
      if (candidates.length >= this.limit('scan')) { tally.waiting.perPass++; continue; }
      let st: fs.Stats;
      // lstat, never stat: a link is never followed (Windows reports a junction or a symbolic link as one)
      try { st = fs.lstatSync(path.join(this.deps.folder, e.name)); } catch { continue; }
      if (!st.isFile()) { tally.notRegular++; continue; }
      candidates.push({ name: e.name, st });
      present.add(e.name);
    }
    for (const name of [...this.seen.keys()]) if (!present.has(name)) this.seen.delete(name);
    for (const name of [...this.overLimit.keys()]) if (!present.has(name)) this.overLimit.delete(name);
    candidates.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs || a.name.localeCompare(b.name));

    let taken = 0, settlingAt: number | undefined, limitSaid = false;
    for (const { name, st } of candidates) {
      if (this.stopped) break;
      const prev = this.seen.get(name), same = !!prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs;
      this.seen.set(name, { size: st.size, mtimeMs: st.mtimeMs });
      if (!same && now - st.mtimeMs < this.settleMs()) { tally.waiting.settling++; settlingAt = Math.min(settlingAt ?? Infinity, st.mtimeMs); continue; }
      if (taken >= this.limit('filesPerPass')) { tally.waiting.perPass++; continue; }
      const room = this.limit('issuesPerDay') - this.today().created;
      const over = this.overLimit.get(name);
      if (room <= 0 || (over && over.day === this.today().day && over.size === st.size && over.mtimeMs === st.mtimeMs && over.fresh > room)) { tally.waiting.dailyLimit++; limitSaid = true; continue; }
      const outcome = await this.take(name, st, room, tally, problem);
      if (outcome === 'taken') { taken++; this.seen.delete(name); }
      else if (outcome === 'locked') tally.waiting.locked++;
      else if (outcome === 'over') { tally.waiting.dailyLimit++; limitSaid = true; }
    }
    if (limitSaid) this.sayLimit(tally.waiting.dailyLimit);
    // a file still being written is looked at again just after it would have settled (one follow-up at a time)
    if (settlingAt !== undefined && !this.followUp && !this.stopped && this.timer) {
      const wait = Math.max(500, Math.min(DROP_FOLDER_EVERY_MS, settlingAt + this.settleMs() - now + 500));
      this.followUp = setTimeout(() => { this.followUp = undefined; this.tick('timer'); }, wait);
      this.followUp.unref?.();
    }
    return finish();
  }

  /** Claims one file (an atomic rename into done/) and files it. A file another program holds is left with nothing done. */
  private async take(name: string, st: fs.Stats, room: number, tally: Tally, problem: (t: string) => void): Promise<'taken' | 'locked' | 'over' | 'gone' | 'failed'> {
    const final = this.finalName(safeStem(name));
    const claim = path.join(this.done, `${CLAIM}${final}`);
    try { fs.renameSync(path.join(this.deps.folder, name), claim); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return 'gone';
      if (isLocked(code)) return 'locked';
      problem(`${name} could not be taken (${code ?? 'unknown error'}); it stays in the folder and is read again next pass.`);
      return 'failed';
    }
    return this.finishClaim(claim, final, name, tally, problem, { room, st });
  }

  /** Puts a claimed file back in the folder (under its own name, or its final name when that one was taken meanwhile). */
  private putBack(claim: string, final: string, droppedAs: string): string {
    const back = fs.existsSync(path.join(this.deps.folder, droppedAs)) ? final : droppedAs;
    fs.renameSync(claim, path.join(this.deps.folder, back));
    return back;
  }

  /**
   * Files a claimed file and moves it to its final name beside its result. A file that does not fit today's limit goes back
   * to the folder with nothing done. Anything unexpected (a crash stand-in, a disk error) puts the file back in the folder
   * to be read again next pass, or, when even that fails, leaves the claim in done/ for the next start; either way the
   * import's ledger keeps it from filing anything twice.
   */
  private async finishClaim(claim: string, final: string, droppedAs: string, tally: Tally, problem: (t: string) => void, opts: { room?: number; st?: fs.Stats } = {}): Promise<'taken' | 'over' | 'failed'> {
    const at = new Date(this.now()).toISOString();
    try {
      const read = this.readClaim(claim);
      const room = opts.room ?? Math.max(0, this.limit('issuesPerDay') - this.today().created);
      // each issue is counted against the day as it is filed, so one filed before an interruption still counts
      const onItem = (ref: string) => { this.today().created++; tally.created++; this.deps.faults?.afterItem?.(ref); };
      const r: DroppedImport = read.refused ? { kind: 'refused', reasons: read.refused } : fileImportsFor(this.deps.issues).dropped(read.text!, { fileName: droppedAs, room, afterItem: onItem });
      if (r.kind === 'wait') {
        const back = this.putBack(claim, final, droppedAs);
        const st = opts.st ?? fs.lstatSync(path.join(this.deps.folder, back));
        this.overLimit.set(back, { size: st.size, mtimeMs: st.mtimeMs, fresh: r.fresh, day: this.today().day });
        return 'over';
      }
      const into = r.kind === 'refused' ? this.refused : this.done;
      const result = this.resultOf(r, at, droppedAs, `${path.basename(into)}/${final}`);
      writeJsonAtomic(path.join(into, `${final.slice(0, -DROP_FILE_SUFFIX.length)}${DROP_RESULT_SUFFIX}`), result);
      this.save();
      this.deps.faults?.beforeMove?.(droppedAs);
      fs.renameSync(claim, path.join(into, final));
      const file: DropPassFile = { file: droppedAs, movedTo: result.movedTo, outcome: result.outcome, ...(result.project ? { projectId: result.project.id, projectName: result.project.name } : {}), ...(result.author ? { author: result.author } : {}), counts: result.counts, ...(result.refused ? { reason: result.refused.reasons[0] } : {}) };
      if (tally.files.length < DROP_FOLDER_LIMITS.listed) tally.files.push(file);
      this.say(result, final);
      this.prune(into);
      return 'taken';
    } catch (error) {
      this.save();
      let back: string | undefined;
      try { back = this.putBack(claim, final, droppedAs); } catch { back = undefined; }
      problem(`${droppedAs} was interrupted (${clip((error as Error).message, 200)}); ${back ? 'it is back in the folder and read again next pass' : 'it is finished at the next start'}, without filing anything twice.`);
      return 'failed';
    }
  }

  /** The claimed file's text, read through one handle that must still be the regular file claimed, within the size limit. */
  private readClaim(claim: string): { text?: string; refused?: string[] } {
    const fd = fs.openSync(claim, 'r');
    try {
      const st = fs.fstatSync(fd), was = fs.lstatSync(claim);
      if (!st.isFile() || was.isSymbolicLink() || (was.ino && st.ino && was.ino !== st.ino)) return { refused: ['It is not a regular file in the drop folder. Nothing was read.'] };
      // a byte-order mark and a little slack over the limit, so the validator says the size in its own words
      if (st.size > DROP_FOLDER_LIMITS.fileBytes + 16) return { refused: [`The file is ${st.size} bytes; an issue import file is at most ${DROP_FOLDER_LIMITS.fileBytes} bytes (2 MB). Nothing was read.`] };
      const buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < st.size) { const n = fs.readSync(fd, buf, off, st.size - off, off); if (!n) break; off += n; }
      return { text: buf.subarray(0, off).toString('utf8') };
    } finally { fs.closeSync(fd); }
  }

  /** A final name free in done/ and refused/ (the file and its result): a name clash gets -2, -3, never an overwrite. */
  private finalName(stem: string): string {
    const stamp = stampOf(this.now());
    for (let n = 1; n < 1000; n++) {
      const base = `${stamp}-${stem}${n > 1 ? `-${n}` : ''}`;
      const names = [`${base}${DROP_FILE_SUFFIX}`, `${base}${DROP_RESULT_SUFFIX}`, `${CLAIM}${base}${DROP_FILE_SUFFIX}`];
      if (![this.done, this.refused].some((d) => names.some((x) => fs.existsSync(path.join(d, x))))) return names[0]!;
    }
    return `${stamp}-${stem}-${newId('n').slice(-8)}${DROP_FILE_SUFFIX}`;
  }

  private resultOf(r: Exclude<DroppedImport, { kind: 'wait' }>, at: string, file: string, movedTo: string): DropResult {
    const base = { format: DROP_RESULT_FORMAT, version: DROP_RESULT_VERSION, at, file, movedTo, ...(r.author ? { author: r.author } : {}), ...(r.project ? { project: { id: r.project.id, name: r.project.name } } : {}) };
    if (r.kind === 'refused') {
      return { ...base, outcome: 'refused', summary: `Refused: ${clip(r.reasons.join(' '), 600)} Nothing was filed.`, counts: { added: 0, alreadyImported: 0, likelyDuplicates: 0, invalid: 0, failed: 0 }, added: [], alreadyImported: [], likelyDuplicates: [], invalid: [], failed: [], refused: { reasons: r.reasons } };
    }
    const counts = { added: r.added.length, alreadyImported: r.already.length, likelyDuplicates: r.duplicates.length, invalid: r.invalid.length, failed: r.failed.length };
    const said = [
      counts.added ? `Filed ${plural(counts.added, 'issue')} to ${r.project.name}: ${r.added.slice(0, 20).map((a) => a.key).join(', ')}${counts.added > 20 ? ` and ${counts.added - 20} more` : ''}.` : `Filed no new issue to ${r.project.name}.`,
      counts.alreadyImported ? `${plural(counts.alreadyImported, 'item')} already imported before.` : '',
      counts.likelyDuplicates ? `${plural(counts.likelyDuplicates, 'likely duplicate')} not filed (an open issue has the same title; the owner can import this file by hand to accept ${counts.likelyDuplicates === 1 ? 'it' : 'them'}).` : '',
      counts.invalid ? `${plural(counts.invalid, 'invalid item')} not filed.` : '',
      counts.failed ? `${plural(counts.failed, 'item')} not filed this time (drop the file again to finish).` : '',
      r.links?.made ? `Made ${plural(r.links.made, 'blocking link')}.` : '',
      r.links?.notMade.length ? `${plural(r.links.notMade.length, 'blocking link')} not made (each listed with why).` : '',
    ].filter(Boolean).join(' ');
    return {
      ...base, outcome: 'imported', summary: said, counts,
      added: r.added.map((a) => ({ ref: a.ref, key: a.key, issueId: a.issueId })),
      alreadyImported: r.already, likelyDuplicates: r.duplicates, invalid: r.invalid, failed: r.failed,
      ...(r.ignored.head.length || r.ignored.items ? { ignored: r.ignored } : {}),
      ...(r.links ? { links: r.links } : {}),
    };
  }

  /** One notice per file (deduplicated by its final name), through the feature's notices path. */
  private say(result: DropResult, final: string): void {
    if (!this.deps.notify) return;
    const key = `issue:drop:${final}`.replace(/[^A-Za-z0-9:._-]/g, '-').slice(0, 300);
    const open = result.project ? { kind: 'issues' as const, projectId: result.project.id } : undefined;
    const who = result.author ? clip(result.author, 60) : 'A session';
    const notice: IssueNotice = result.outcome === 'refused'
      ? { key, title: 'The issues drop folder refused a file', body: `${clip(result.file, 80)}: ${clip(result.refused!.reasons[0] ?? 'it could not be read', 180)} Nothing was filed; its result is in refused.`, ...(open ? { open } : {}) }
      : { key, title: `${who} filed ${plural(result.counts.added, 'issue')} to ${clip(result.project!.name, 50)} through the drop folder`, body: result.summary, ...(open ? { open } : {}) };
    try { this.deps.notify([notice]); } catch { /* a notice cannot undo what was filed */ }
  }

  /** Once a day: today's limit is reached and files wait in the folder. */
  private sayLimit(waiting: number): void {
    if (!this.deps.notify || !waiting) return;
    const t = this.today();
    try { this.deps.notify([{ key: `issue:drop-limit:${t.day}`, title: 'The issues drop folder reached today\'s limit', body: `${plural(t.created, 'issue')} filed through it today (the limit is ${this.limit('issuesPerDay')}); ${waiting === 1 ? '1 file waits in the folder and is' : `${waiting} files wait in the folder and are`} read tomorrow. Nothing was dropped.` }]); } catch { /* the pass's answer says it too */ }
  }

  /** Keeps the newest result pairs in a folder; older pairs this code named are deleted. Only regular files, never links. */
  private prune(dir: string): void {
    let names: string[];
    try { names = fs.readdirSync(dir).filter((n) => KEPT_NAME.test(n)); } catch { return; }
    const bases = [...new Set(names.map((n) => n.replace(/(\.aos-issues\.json|\.result\.json)$/, '')))].sort();
    const keep = this.limit('keepResults');
    if (bases.length <= keep) return;
    const gone = new Set(bases.slice(0, bases.length - keep));
    for (const n of names) {
      if (!gone.has(n.replace(/(\.aos-issues\.json|\.result\.json)$/, ''))) continue;
      const p = path.join(dir, n);
      try { if (fs.lstatSync(p).isFile()) fs.unlinkSync(p); } catch { /* pruned next time */ }
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.stateFile()), { recursive: true });
      writeJsonAtomic(this.stateFile(), { version: 1, day: this.kept.day, created: this.kept.created, ...(this.kept.lastTaken ? { lastTaken: this.kept.lastTaken } : {}) });
    } catch { /* the count is in memory; the next file taken writes it again */ }
  }
}
