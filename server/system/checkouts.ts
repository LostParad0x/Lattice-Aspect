import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentSummary, Project } from '../../shared/types.js';
import { removalBlockers, sharedWords, type Checkout, type CheckoutInventory, type CheckoutLeftover, type CheckoutRemoval, type CheckoutSession, type CheckoutTeam, type ProjectCheckouts, type SharedCheckout } from '../../shared/checkouts.js';
import type { NoticeTarget } from '../../shared/notifications.js';
import { checkoutEvidence, worktreesEvidence, type EvidenceOptions } from '../lib/evidence.js';
import type { CheckoutState, WorktreeEntry, WorktreeListing } from '../lib/git.js';
import { coded } from '../lib/http.js';
import { gitExecutable } from '../lib/git-safety.js';
import { isInside } from '../lib/paths.js';
import { withoutServiceSecrets } from '../lib/service-secrets.js';
import { finishOnExit } from '../orchestration/worktrees.js';

/**
 * Housekeeping: the checkout inventory, the two-writers warning and the removal of a worktree that holds nothing
 * (upgrade plan 1.6, 2026-11-10; shared/checkouts.ts).
 *
 * Reading. Git is asked through the evidence worker (lib/evidence.ts), never on the main thread: one job lists a
 * project's worktrees, one job per checkout reads its state, one after another on the background lane, each with its own
 * deadline. The answers are kept per project and served at once; an ask that finds them older than a minute starts the
 * next reading behind the answer. Sessions are read new on every ask from the agents list the app already keeps, and a
 * session's checkout is found from its working folder with file lookups alone (the nearest folder holding .git).
 *
 * The warning. Two or more live sessions that can write in one checkout are listed in the inventory and announced once
 * through Needs you (notifications/center.ts), from the list its own check has just read. Nothing is stopped, fenced or sent.
 *
 * Removing. Never by itself. One worktree, named by the owner on the page, with git's facts read again at that moment
 * and every reason in removalBlockers refusing it. A link git ignores (a node_modules junction) is removed as a link,
 * with the call that refuses a real folder, so nothing is ever deleted through it. Then `git worktree remove` without
 * force, which itself refuses a worktree with changed or untracked files. The branch is kept. A leftover folder (one
 * git no longer lists) goes only when it is empty or holds nothing but links: its links as links, then the folder with
 * the call that refuses one that still holds anything.
 */

const FRESH_MS = 60_000;
/** How soon a project git did not answer for is asked about again. */
const RETRY_MS = 10_000;
/** How long an ask waits for a reading it has no answer from yet; after that it says what it has. */
const FIRST_WAIT_MS = 20_000;
const REMOVE_TIMEOUT_MS = 120_000;
const ROOT_CACHE_MS = 30_000;
const KNOWN_FRESH_MS = 60_000;
const SESSIONS_SHOWN = 8;

export interface CheckoutDeps {
  projects(): Project[];
  /** Every session the app lists, app-run and observed. */
  agents(): Promise<AgentSummary[]>;
  /** The sessions the last list held and when it was read, without reading again (AgentService.knownAgents). The
   * notification check uses it: attention has read the list a moment before, and one check must cost one reading. */
  known?(): { at: number; agents: AgentSummary[] };
  /** Current pool records, including copies claimed by an agent. */
  poolEntries?(): ReadonlyArray<{ id?: string; worktreePath: string; branch?: string; poolState: string; ownerSessionId?: string | null }>;
  retireClaim?(claim: { id: string; path: string; branch: string; ownerSessionId: string }): void;
  /** The worktrees every existing team lists (TeamService.worktrees). */
  teams?(): Array<{ path: string; teamId: string; team: string; handle: string; archived: boolean }>;
  /** The folder the app keeps a repository's team worktrees in (WorktreeService.repoFolder). */
  teamFolders?(top: string, common: string): string[];
  /** The app's own data folder: its summary runs work inside it and are not sessions of a checkout. */
  dataDir?: string;
  /** Told of every removal, for the app's history. */
  record?(event: { projectId: string; by: string; removal: CheckoutRemoval }): void;
  now?(): number;
}

type Read = { entry: WorktreeEntry; state?: CheckoutState; unchecked?: string };
/** at: what the next ask measures its age from. checked: when git gave the facts held here (absent: it never has). */
interface ProjectRead { root: string; at: number; checked?: number; listing?: WorktreeListing; reads: Read[]; leftovers: CheckoutLeftover[]; error?: string }
type Placed = CheckoutSession & { managed: boolean; root: string; cwd: string };
type TakenLink = { rel: string; full: string; target: string; folder: boolean };

const key = (p: string) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
const real = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const samePath = (a: string, b: string) => key(a) === key(b) || key(real(a)) === key(real(b));
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);

/** Whether a session can change files: an app-run conversation by its role, or set to Trusted in Standard Local, which has
 * every tool in any role (2026-11-12); an observed one by what it last ran with. */
export function sessionWrites(a: Pick<AgentSummary, 'managedPolicy' | 'provider' | 'sandbox' | 'permissionMode'>): CheckoutSession['writes'] {
  if (a.managedPolicy) return a.managedPolicy.policy === 'workspace' || a.managedPolicy.allTools ? 'yes' : 'no';
  if (a.provider === 'codex' && a.sandbox) return a.sandbox === 'read-only' ? 'no' : 'yes';
  if (a.provider === 'claude' && a.permissionMode) return a.permissionMode === 'plan' ? 'no' : 'yes';
  return 'unknown';
}

/**
 * Whether a session counts as a writer for the warning. An observed session: open or working, and not known to be
 * read-only (Agentic OS cannot fence it). An app-run conversation: only while its turn runs and it can change files (its
 * role writes, or it is Trusted in Standard Local in any role: the writer fence does not hold a Trusted reviewer, so it and
 * an editor can write in one folder at once, docs/TRUST-MODEL.md "Two writers"); between turns the app's own writer fence
 * decides who writes next, so a team sharing one folder is not a warning by itself.
 */
function isWriter(s: Placed): boolean {
  return s.managed ? s.state === 'working' && s.writes === 'yes' : s.live && s.writes !== 'no';
}

export class CheckoutService {
  private readonly byProject = new Map<string, ProjectRead>();
  private scanning?: Promise<void>;
  private removing = false;
  private readonly roots = new Map<string, { at: number; root?: string }>();
  /** Per checkout, the writers already announced together: a writer that joins is news, one that leaves is not. */
  private readonly announced = new Map<string, Set<string>>();
  private readonly now: () => number;

  constructor(private readonly deps: CheckoutDeps) {
    this.now = deps.now ?? Date.now;
  }

  // ---------------------------------------------------------------- sessions (file lookups only; no git)

  /** The checkout a working folder is in: the nearest folder, itself or above, that holds .git. A folder that is gone is in none. */
  private rootOf(cwd: string): string | undefined {
    const k = key(cwd), hit = this.roots.get(k), now = this.now();
    if (hit && now - hit.at < ROOT_CACHE_MS) return hit.root;
    let root: string | undefined;
    try {
      if (fs.statSync(cwd).isDirectory()) {
        for (let dir = path.resolve(cwd), depth = 0; depth < 40; depth++) {
          if (fs.existsSync(path.join(dir, '.git'))) { root = dir; break; }
          const up = path.dirname(dir);
          if (up === dir) break;
          dir = up;
        }
      }
    } catch { root = undefined; }
    if (this.roots.size > 2000) this.roots.clear();
    this.roots.set(k, { at: now, ...(root ? { root } : {}) });
    return root;
  }

  /** lastList: what the newest list held, if it is no older than a minute, instead of reading the list again. */
  private async sessions(lastList = false): Promise<Placed[]> {
    let agents: AgentSummary[] = [];
    try {
      const held = lastList ? this.deps.known?.() : undefined;
      agents = held && this.now() - held.at < KNOWN_FRESH_MS ? held.agents : await this.deps.agents();
    } catch { agents = []; }
    const own = this.deps.dataDir ? key(path.join(this.deps.dataDir, 'agents', 'summary')) : undefined;
    const out: Placed[] = [];
    for (const a of agents) {
      if (!a.cwd || (own && (key(a.cwd) === own || key(a.cwd).startsWith(own + path.sep)))) continue;
      const root = this.rootOf(a.cwd);
      if (!root) continue;
      const managed = !!a.managedId;
      // a conversation Agentic OS runs is open in it until it is archived: between turns it waits, it has not ended
      const state = managed && a.state !== 'working' ? 'idle' : a.state;
      out.push({ key: a.key, title: clip(a.title || a.key, 80), provider: a.provider, runs: a.origin === 'agentic-os' ? 'app-run' : 'observed', state, live: state === 'working' || state === 'idle', writes: sessionWrites(a), ...(a.lastActivityAt ? { lastActivityAt: a.lastActivityAt } : {}), managed, root, cwd: a.cwd });
    }
    return out;
  }

  private static shown(s: Placed): CheckoutSession {
    return { key: s.key, title: s.title, provider: s.provider, runs: s.runs, state: s.state, live: s.live, writes: s.writes, ...(s.lastActivityAt ? { lastActivityAt: s.lastActivityAt } : {}) };
  }

  /** The registered project a checkout belongs to: its own folder, or the main checkout its .git file leads back to. */
  private projectOf(root: string): Project | undefined {
    const projects = this.deps.projects().filter((p) => !p.archived && p.rootPath);
    const direct = projects.find((p) => samePath(p.rootPath!, root));
    if (direct) return direct;
    try {
      const dot = path.join(root, '.git');
      if (!fs.statSync(dot).isFile()) return undefined;
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dot, 'utf8').slice(0, 4096));
      if (!m) return undefined;
      const gitDir = path.resolve(root, m[1]!), common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
      return path.basename(common).toLowerCase() === '.git' ? projects.find((p) => samePath(p.rootPath!, path.dirname(common))) : undefined;
    } catch { return undefined; }
  }

  private sharedFrom(sessions: Placed[]): SharedCheckout[] {
    const groups = new Map<string, Placed[]>();
    for (const s of sessions) if (isWriter(s)) groups.set(key(s.root), [...(groups.get(key(s.root)) ?? []), s]);
    const out: SharedCheckout[] = [];
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const project = this.projectOf(group[0]!.root);
      out.push({ path: group[0]!.root, ...(project ? { projectId: project.id, projectName: project.name } : {}), sessions: group.map(CheckoutService.shown) });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** The checkouts in which two or more live sessions can write, right now. Reads no repository. */
  async shared(lastList = false): Promise<SharedCheckout[]> {
    return this.sharedFrom(await this.sessions(lastList));
  }

  /**
   * The same, as Needs you announces it (notifications/center.ts reads this on its own check). The key changes only when
   * a writer joins that was not yet announced for that checkout, so a pair is said once, a third session is said once
   * more, and one that leaves and returns is not said again.
   */
  async notices(): Promise<Array<{ key: string; title: string; body: string; target: NoticeTarget }>> {
    const out: Array<{ key: string; title: string; body: string; target: NoticeTarget }> = [];
    for (const s of await this.shared(true)) {
      const k = key(s.path), said = this.announced.get(k) ?? new Set<string>();
      for (const x of s.sessions) said.add(x.key);
      if (this.announced.size > 500) this.announced.clear();
      this.announced.set(k, said);
      out.push({ key: `writers:${hash(k)}:${hash([...said].sort().join('\n'))}`, ...sharedWords(s), target: { kind: 'app' } });
    }
    return out;
  }

  // ---------------------------------------------------------------- git's facts (through the evidence worker)

  private async readProject(root: string, options: EvidenceOptions): Promise<Omit<ProjectRead, 'root' | 'at' | 'checked'>> {
    const listing = await worktreesEvidence(root, options);
    if (!listing) return { reads: [], leftovers: [] };
    const reads: Read[] = [];
    for (const entry of listing.worktrees) {
      if (entry.bare) continue;
      if (entry.prunable) { reads.push({ entry }); continue; }
      reads.push(await this.readCheckout(entry, listing, options));
    }
    return { listing, reads, leftovers: this.leftovers(root, listing) };
  }

  private async readCheckout(entry: WorktreeEntry, listing: WorktreeListing, options: EvidenceOptions): Promise<Read> {
    try {
      const state = await checkoutEvidence({ root: entry.path, ...(entry.head ? { head: entry.head } : {}), ...(entry.branch ? { branch: entry.branch } : {}), ...(listing.defaultBranch ? { defaultBranch: listing.defaultBranch } : {}), main: samePath(entry.path, listing.main) }, options);
      return state ? { entry, state } : { entry, unchecked: 'git gave no answer for this folder' };
    } catch (error) { return { entry, unchecked: clip((error as Error).message.replace(/\.$/, ''), 160) }; }
  }

  /**
   * Folders in the project's worktree folders that git does not list: what a removal that failed part-way, or a deleted
   * worktree entry, left behind. Only folders made for worktrees are looked in: <main>/.claude/worktrees, and this
   * repository's folder under the app's own worktree root. Counted and listed with lstat; nothing in them is opened.
   */
  private leftovers(root: string, listing: WorktreeListing): CheckoutLeftover[] {
    const known = new Set(listing.worktrees.map((w) => key(w.path)));
    const folders = [path.join(listing.main, '.claude', 'worktrees')];
    try { if (this.deps.teamFolders && listing.common) folders.push(...this.deps.teamFolders(real(root), real(listing.common))); } catch { /* no team folder for it */ }
    const out: CheckoutLeftover[] = [];
    for (const folder of folders) {
      let names: fs.Dirent[];
      try { names = fs.readdirSync(folder, { withFileTypes: true }); } catch { continue; }
      for (const e of names.slice(0, 500)) {
        const full = path.join(folder, e.name);
        if (!e.isDirectory() || e.name.startsWith('.') || known.has(key(full))) continue;
        let entries = 0, at: number | undefined, read = false;
        const links: string[] = [];
        try {
          at = fs.lstatSync(full).mtimeMs;
          for (const inner of fs.readdirSync(full, { withFileTypes: true })) { entries++; if (inner.isSymbolicLink()) links.push(inner.name); }
          read = true;
        } catch { /* unreadable: listed with what is known */ }
        out.push({ path: full, root: folder, entries, links: links.slice(0, 10), removable: read && entries === links.length && links.length <= 10, ...(at ? { lastWriteAt: new Date(at).toISOString() } : {}) });
      }
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** One reading at a time. Only the projects whose answer is missing or older than a minute are asked about, unless all are asked for. */
  private scan(projects: Project[], all: boolean): Promise<void> {
    this.scanning ??= (async () => {
      for (const p of projects) {
        const root = p.rootPath!, at = this.now(), held = this.byProject.get(p.id);
        if (!all && held && held.root === root && at - held.at <= FRESH_MS) continue;
        // the background lane is shared with the overview's polls: a job may wait its turn for as long as the worker allows
        try { this.byProject.set(p.id, { root, at, checked: at, ...(await this.readProject(root, { lane: 'background', timeoutMs: 10_000 })) }); }
        catch (error) {
          // git did not answer in time: the last answer stays, marked with why it is not newer, and is asked for again soon
          const last = this.byProject.get(p.id), why = clip((error as Error).message, 200), soon = at - FRESH_MS + RETRY_MS;
          this.byProject.set(p.id, last && last.root === root ? { ...last, at: soon, error: why } : { root, at: soon, reads: [], leftovers: [], error: why });
        }
      }
    })().finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  // ---------------------------------------------------------------- the inventory

  /** The team a worktree belongs to, from the record the app keeps beside it and from what the teams themselves list. */
  private teamOf(entry: WorktreeEntry): CheckoutTeam | undefined {
    let listed: ReturnType<NonNullable<CheckoutDeps['teams']>>[number] | undefined;
    try { listed = this.deps.teams?.().find((t) => samePath(t.path, entry.path)); }
    catch { throw coded('Couldn’t check which team owns this working copy. Try again before removing it.', 'UNAVAILABLE'); }
    let initial: string | undefined;
    try {
      const file = `${entry.path}.json`, stat = fs.lstatSync(file);
      if (stat.isFile() && stat.size < 65_536 && entry.branch?.startsWith('agentic-os/')) {
        const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
        // A teammate refresh can move the comparison base. Older records prove only an exact base match.
        const snapshot = rec.initialHead === undefined ? rec.base : rec.initialHead;
        if (typeof rec.path === 'string' && samePath(rec.path, entry.path) && rec.branch === entry.branch
            && typeof snapshot === 'string' && !fs.lstatSync(`${entry.path}.unresolved.json`, { throwIfNoEntry: false })) initial = snapshot;
      }
    } catch { initial = undefined; }
    if (!listed && !initial) return undefined;
    return { ...(listed ? { teamId: listed.teamId, name: listed.team, handle: listed.handle, archived: listed.archived } : {}), exists: !!listed, startingSnapshot: !!initial && initial === entry.head };
  }

  // The pool uses the same branches and side records as teams. Only a live
  // claim with an owner passes back to the usual team and session rules.
  private poolPaths(rows = this.deps.poolEntries?.() ?? []) {
    const paths = new Map<string, 'spare' | 'held' | 'recovery'>(), seen = new Set<string>();
    for (const row of rows) {
      if (row.poolState === 'archived') continue;
      const dir = key(row.worktreePath);
      if (seen.has(dir)) { paths.set(dir, 'recovery'); continue; }
      seen.add(dir);
      if (row.ownerSessionId && ['claimed', 'dirty'].includes(row.poolState)) continue;
      paths.set(dir, row.poolState === 'prepared' ? 'spare' : ['broken', 'dirty'].includes(row.poolState) ? 'recovery' : 'held');
    }
    return paths;
  }

  private requireReleased(dir: string) {
    if (this.poolPaths().has(key(dir))) throw coded('Lattice Aspect is keeping this working copy for agents. You can’t remove it here.', 'CONFLICT');
  }

  private checkout(read: Read, listing: WorktreeListing, sessions: Placed[], pool = this.poolPaths()): Checkout {
    const { entry, state } = read, main = samePath(entry.path, listing.main);
    const mine = sessions.filter((s) => key(s.root) === key(entry.path)).sort((a, b) => Number(b.live) - Number(a.live) || (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
    const present = mine.filter((s) => s.state !== 'ended'), ended = mine.filter((s) => s.state === 'ended');
    const shownEnded = ended.slice(0, Math.max(0, SESSIONS_SHOWN - present.length));
    const held = main ? undefined : pool.get(key(entry.path));
    const team = main || held ? undefined : this.teamOf(entry);
    const facts: Omit<Checkout, 'blockers'> = {
      path: entry.path, main,
      ...(entry.branch ? { branch: entry.branch } : {}), ...(entry.detached ? { detached: true } : {}), ...(entry.head ? { head: entry.head } : {}),
      ...(entry.locked !== undefined ? { locked: entry.locked } : {}), ...(entry.prunable ? { missing: true } : {}),
      ...(state ? { dirty: state.dirty, ignored: state.ignored, ...(state.ignoredMore ? { ignoredMore: state.ignoredMore } : {}), ...(state.ahead !== undefined ? { ahead: state.ahead } : {}), ...(state.own !== undefined ? { own: state.own } : {}), ...(state.lastWriteAt ? { lastWriteAt: state.lastWriteAt } : {}) } : {}),
      ...(entry.lastCommit ? { lastCommit: entry.lastCommit } : {}),
      ...(read.unchecked ? { unchecked: read.unchecked } : {}),
      ...(held === 'recovery' ? { pool: 'held' as const, recovery: true } : held ? { pool: held } : {}), ...(team ? { team } : {}),
      // every session that has not ended is kept in the answer: the reasons below are read from it
      sessions: [...present, ...shownEnded].map(CheckoutService.shown), endedMore: ended.length - shownEnded.length,
      writers: mine.filter(isWriter).length,
    };
    return { ...facts, blockers: removalBlockers(facts, listing.defaultBranch) };
  }

  /**
   * Every registered project's checkouts. Git's facts come from the last reading (at most a minute old once one exists;
   * `fresh` asks again and waits for it); the sessions in each checkout and the two-writers list are read now.
   */
  async inventory(opts: { fresh?: boolean } = {}): Promise<CheckoutInventory> {
    const projects = this.deps.projects().filter((p) => !p.archived && p.rootPath), now = this.now();
    for (const id of [...this.byProject.keys()]) if (!projects.some((p) => p.id === id)) this.byProject.delete(id);
    const unread = projects.some((p) => this.byProject.get(p.id)?.root !== p.rootPath);
    if (opts.fresh || unread || projects.some((p) => now - this.byProject.get(p.id)!.at > FRESH_MS)) {
      // an ask for a new reading that arrives while one runs waits for it and for one more, which began after the ask
      const running = this.scanning, next = (running && opts.fresh ? running.then(() => this.scan(projects, true)) : this.scan(projects, !!opts.fresh)).catch(() => undefined);
      if (opts.fresh || unread) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([next, new Promise<void>((resolve) => { timer = setTimeout(resolve, FIRST_WAIT_MS); timer.unref?.(); })]);
        clearTimeout(timer);
      }
    }
    const sessions = await this.sessions();
    const rows = this.deps.poolEntries?.() ?? [];
    const seen = new Set<string>(), out: ProjectCheckouts[] = [], pool = this.poolPaths(rows);
    for (const p of projects) {
      const read = this.byProject.get(p.id);
      if (!read || read.root !== p.rootPath) continue;
      // not a repository root (and nothing went wrong asking): it has no checkouts to list
      if (!read.listing && !read.error) continue;
      // two projects on one repository (one registered on a worktree of the other): its checkouts are listed once
      const repo = read.listing?.common ? key(read.listing.common) : `project:${p.id}`;
      if (seen.has(repo)) continue;
      seen.add(repo);
      out.push({
        projectId: p.id, name: p.name, root: p.rootPath!, ...(read.listing?.defaultBranch ? { defaultBranch: read.listing.defaultBranch } : {}), ...(read.checked ? { checkedAt: new Date(read.checked).toISOString() } : {}), ...(read.error ? { error: read.error } : {}),
        checkouts: read.listing ? read.reads.map((r) => this.checkout(r, read.listing!, sessions, pool)) : [],
        leftovers: read.leftovers.flatMap(l => {
          const held = pool.get(key(l.path));
          return held === 'recovery' ? [{ ...l, removable: false, recovery: true }] : held ? [] : [l];
        }),
      });
    }
    const listed = new Set(out.flatMap(p => [...p.checkouts, ...p.leftovers].map(c => key(c.path))));
    const recoveries = rows.flatMap(r => r.poolState !== 'archived' && r.branch && path.isAbsolute(r.worktreePath)
      && pool.get(key(r.worktreePath)) === 'recovery' && !listed.has(key(r.worktreePath))
      ? [{ path: r.worktreePath, branch: r.branch }] : []);
    return { at: new Date(this.now()).toISOString(), refreshing: !!this.scanning, projects: out, shared: this.sharedFrom(sessions), ...(recoveries.length ? { recoveries } : {}) };
  }

  // ---------------------------------------------------------------- removing one worktree

  /**
   * Removes one worktree the owner named, if every check passes at this moment. `head` is the commit the page showed: a
   * worktree that moved since is refused. Refuses with every reason, having changed nothing; a link it removed before git
   * refused is put back.
   */
  async remove(input: { projectId: string; path: string; head: string }, by = 'You'): Promise<CheckoutRemoval> {
    const project = this.deps.projects().find((p) => p.id === input.projectId);
    if (!project?.rootPath) throw coded('Project not found, or it has no folder.', 'NOT_FOUND');
    if (this.removing) throw coded('Another worktree is being removed. Try again when it has finished; nothing was removed.', 'CONFLICT');
    this.removing = true;
    try {
      // read again now, on the control lane: the answer a removal rests on is never one that was kept
      const control: EvidenceOptions = { lane: 'control' };
      const listing = await worktreesEvidence(project.rootPath, control);
      if (!listing) throw coded('This project\'s folder is not a git repository root. Nothing was removed.', 'BAD_REQUEST');
      const entry = listing.worktrees.find((w) => key(w.path) === key(input.path));
      if (!entry || entry.bare) throw coded('Git does not list that folder as a worktree of this project. Nothing was removed.', 'NOT_FOUND');
      const rows = this.deps.poolEntries?.() ?? [];
      const claim = rows.find(r => r.poolState !== 'archived' && key(r.worktreePath) === key(entry.path));
      const facts = this.checkout(entry.prunable ? { entry } : await this.readCheckout(entry, listing, control), listing, await this.sessions(), this.poolPaths(rows));
      if (facts.blockers.length) throw coded(`Not removed. ${facts.blockers.join(' ')}`, 'CONFLICT', { issues: facts.blockers });
      if (!entry.head || entry.head !== input.head) throw coded('This worktree is at another commit than the one you were shown. Look at it again; nothing was removed.', 'STALE');
      if (samePath(entry.path, listing.main) || samePath(entry.path, project.rootPath)) throw coded('The main checkout and the project\'s own folder are never removed.', 'FORBIDDEN');

      // Links git ignores go first, each as a link: unlink removes a junction or symbolic link and refuses a real folder,
      // so the folder a link points at (the main checkout's node_modules) is never entered or deleted.
      const links: TakenLink[] = [];
      try {
        for (const item of facts.ignored ?? []) {
          const full = path.resolve(entry.path, item.path);
          if (!isInside(entry.path, full) || key(full) === key(entry.path)) throw coded(`${item.path} is not inside the worktree. Nothing was removed.`, 'FORBIDDEN');
          // nothing on the way to it may be a link: a link reached through another link is not this worktree's to remove
          for (let up = path.dirname(full); key(up) !== key(entry.path); up = path.dirname(up)) if (up === path.dirname(up) || fs.lstatSync(up).isSymbolicLink()) throw coded(`${item.path} is reached through a link. Nothing was removed.`, 'FORBIDDEN');
          links.push(takeLink(item.path, full));
        }
        // with the links gone nothing may be left but clean tracked files, or git would delete more than was shown
        const again = await this.readCheckout(entry, listing, control);
        if (!again.state || again.state.dirty || again.state.ignored.length || again.state.ignoredMore) throw coded(`It changed while it was being removed${again.unchecked ? ` (${again.unchecked})` : ''}. Look at it again; nothing was removed.`, 'CONFLICT');
        const current = this.deps.poolEntries?.() ?? [];
        const latest = current.find(r => r.poolState !== 'archived' && key(r.worktreePath) === key(entry.path));
        if (this.poolPaths(current).has(key(entry.path)) || latest?.id !== claim?.id || latest?.ownerSessionId !== claim?.ownerSessionId
            || latest?.poolState !== claim?.poolState || (latest && (latest.branch !== entry.branch || !facts.team || facts.team.exists))) {
          throw coded('The working copy’s reservation changed. Check who owns it before trying again.', 'CONFLICT');
        }
        await runGit(listing.main, ['worktree', 'remove', entry.path], REMOVE_TIMEOUT_MS);
      } catch (error) { throw putBack(links, entry.path, error); }
      if (fs.existsSync(entry.path)) throw coded(`Git removed the worktree from its list, but the folder ${entry.path} is still there. Nothing else was deleted.`, 'UNAVAILABLE');
      // A deleted team's copy can still carry its original pool claim. Retire that exact claim only after Git succeeded.
      if (claim?.id && claim.branch && claim.ownerSessionId) {
        this.deps.retireClaim?.({ id: claim.id, path: claim.worktreePath, branch: claim.branch, ownerSessionId: claim.ownerSessionId });
      }
      // a team worktree's record beside it (one file, named for the folder) goes with it
      if (facts.team && !facts.team.exists) { try { fs.unlinkSync(`${entry.path}.json`); } catch { /* none, or kept */ } }
      this.byProject.delete(project.id);
      this.roots.clear();
      const removal: CheckoutRemoval = { removed: entry.path, ...(entry.branch ? { branch: entry.branch } : {}), links: links.map((l) => l.rel) };
      try { this.deps.record?.({ projectId: project.id, by, removal }); } catch { /* a record, never a gate */ }
      return removal;
    } finally { this.removing = false; }
  }

  /**
   * Removes a leftover folder: one in the project's worktree folders that git does not list, and only when it is empty or
   * holds nothing but links. Each link goes as a link; then the folder itself, with the call that refuses a folder that
   * still holds anything. So nothing but links and one empty folder can ever go, whatever changed since the page looked.
   */
  async removeLeftover(input: { projectId: string; path: string }, by = 'You'): Promise<CheckoutRemoval> {
    const project = this.deps.projects().find((p) => p.id === input.projectId);
    if (!project?.rootPath) throw coded('Project not found, or it has no folder.', 'NOT_FOUND');
    if (this.removing) throw coded('Another folder is being removed. Try again when it has finished; nothing was removed.', 'CONFLICT');
    this.removing = true;
    try {
      const listing = await worktreesEvidence(project.rootPath, { lane: 'control' });
      if (!listing) throw coded('This project\'s folder is not a git repository root. Nothing was removed.', 'BAD_REQUEST');
      // found again now, the same way the list finds it: in a folder made for worktrees, and not one git lists
      const found = this.leftovers(project.rootPath, listing).find((l) => key(l.path) === key(input.path));
      if (!found) throw coded('That folder is not a leftover in this project\'s worktree folders. Nothing was removed.', 'NOT_FOUND');
      const inside = (await this.sessions()).filter((s) => s.state !== 'ended' && isInside(found.path, s.cwd));
      this.requireReleased(found.path);
      if (inside.length) throw coded(`Not removed. ${inside.slice(0, 3).map((s) => s.title).join(', ')} ${inside.length === 1 ? 'has' : 'have'} it as ${inside.length === 1 ? 'its' : 'their'} working folder.`, 'CONFLICT');
      const entries = fs.readdirSync(found.path, { withFileTypes: true }), files = entries.filter((e) => !e.isSymbolicLink());
      if (files.length) throw coded(`Not removed. It holds ${files.length} ${files.length === 1 ? 'entry that is not a link' : 'entries that are not links'} (${files.slice(0, 4).map((e) => e.name).join(', ')}${files.length > 4 ? ', and more' : ''}): look inside and delete it yourself.`, 'CONFLICT');
      const links: TakenLink[] = [];
      try {
        for (const e of entries) links.push(takeLink(e.name, path.join(found.path, e.name)));
        // not recursive: it removes an empty folder and refuses any other
        try { fs.rmdirSync(found.path); }
        catch (error) { throw coded(`Not removed. It is no longer empty, or could not be removed (${(error as NodeJS.ErrnoException).code ?? 'unknown'}). Look at it again; nothing in it was deleted.`, 'CONFLICT'); }
      } catch (error) { throw putBack(links, found.path, error); }
      this.byProject.delete(project.id);
      this.roots.clear();
      const removal: CheckoutRemoval = { removed: found.path, links: links.map((l) => l.rel), leftover: true };
      try { this.deps.record?.({ projectId: project.id, by, removal }); } catch { /* a record, never a gate */ }
      return removal;
    } finally { this.removing = false; }
  }
}

/**
 * Removes one link as a link and says what it pointed at, so it can be put back. unlink removes a junction or a symbolic
 * link and refuses a real folder (EPERM), so the folder a link points at is never entered and never deleted.
 */
function takeLink(rel: string, full: string): TakenLink {
  if (!fs.lstatSync(full).isSymbolicLink()) throw coded(`${rel} is not a link any more. Look at it again; nothing was removed.`, 'CONFLICT');
  const target = fs.readlinkSync(full);
  let folder = true;
  try { folder = fs.statSync(full).isDirectory(); } catch { /* it points at nothing: put back as it most often is */ }
  fs.unlinkSync(full);
  return { rel, full, target, folder };
}

/** After a refusal: the links already taken are put back, and the refusal says so if one could not be. Returns the error to throw. */
function putBack(links: TakenLink[], folder: string, error: unknown): Error {
  const lost: string[] = [];
  for (const l of links.splice(0).reverse()) {
    if (!fs.existsSync(folder)) break;
    try { fs.symlinkSync(l.target, l.full, l.folder ? 'junction' : 'file'); } catch { lost.push(l.rel); }
  }
  return lost.length ? coded(`${(error as Error).message} Its link${lost.length === 1 ? '' : 's'} ${lost.join(', ')} could not be put back.`, (error as { code?: string }).code ?? 'UNAVAILABLE') : (error as Error);
}

/** One git command that changes something (only `worktree remove` uses it), with a time limit and without prompts, hooks' output or the service's secrets.
 * git by its absolute path, never a git.exe in the folder (lib/git-safety.ts), and no lazy fetch or transport. */
function runGit(cwd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const exe = gitExecutable();
    if (!exe) return reject(coded('git could not start: it was not found on an absolute PATH entry. Nothing else was deleted.', 'UNAVAILABLE'));
    // hooks off too: `worktree remove` checks the worktree is clean with a status of its own, which ran the repository's
    // post-index-change hook in a probe (review of 2026-11-11, item 4)
    const child = spawn(exe, ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, ...args], { cwd, env: { ...withoutServiceSecrets(process.env), GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    const timer = setTimeout(() => { child.kill(); reject(coded(`git ${args[0]} ${args[1] ?? ''} ran over its time limit and was stopped.`, 'UNAVAILABLE')); }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => err.push(b));
    child.on('error', (e) => { clearTimeout(timer); reject(coded(`git could not start: ${e.message}`, 'UNAVAILABLE')); });
    const clearExit = finishOnExit(child, 1500);
    child.once('close', (code) => {
      clearTimeout(timer); clearExit();
      if (code !== 0) return reject(coded(`Git refused: ${Buffer.concat(err).toString('utf8').trim().slice(0, 400) || `exit ${code}`}. Nothing else was deleted.`, 'CONFLICT'));
      resolve(Buffer.concat(out).toString('utf8'));
    });
  });
}
