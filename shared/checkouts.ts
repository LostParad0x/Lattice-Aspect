/**
 * Housekeeping (upgrade plan 1.6, 2026-11-10): the checkouts of each registered project. A checkout is the project's
 * main folder or one of its git worktrees. The inventory says, for each: its branch, whether anything in it is changed
 * or uncommitted, its last commit and the last write seen, whether its branch is merged, which sessions have it as their
 * working folder, and whether it is a team's worktree and that team still exists. It also lists folders in the project's
 * worktree folders that git no longer knows. Everything here is read; the one change is removing a worktree, which is
 * offered only when `blockers` is empty and is checked again on the service before anything is touched.
 */

export interface CheckoutSession {
  /** provider:sessionId, as the Agents list has it. */
  key: string;
  title: string;
  provider: string;
  /** app-run: a conversation Agentic OS runs itself. observed: a session started elsewhere that it only reads. */
  runs: 'app-run' | 'observed';
  state: 'working' | 'idle' | 'active' | 'ended';
  /** Known to be running or open now (working or idle). 'active' is "recently written, liveness unknown": not live, but present. */
  live: boolean;
  /** Whether it can change files: app-run by its role; observed by the sandbox or permission mode it last ran with. */
  writes: 'yes' | 'no' | 'unknown';
  lastActivityAt?: string;
}

/** Something in a checkout that git ignores. A link (a junction or symbolic link, such as node_modules) is removed as a link; anything else stays the owner's to remove. */
export interface CheckoutIgnored { path: string; link: boolean }

export interface CheckoutTeam {
  /** The team it belongs to, while that team exists. */
  teamId?: string;
  name?: string;
  handle?: string;
  archived?: boolean;
  /** False: no team lists this worktree any more (the team was deleted). */
  exists: boolean;
  /** Its branch still points at the snapshot of the project it started from: no teammate committed anything in it. */
  startingSnapshot: boolean;
}

export interface Checkout {
  path: string;
  /** The repository's own folder; never removable. */
  main: boolean;
  /** Short branch name; absent when HEAD is detached. */
  branch?: string;
  detached?: boolean;
  /** Full hash of HEAD, as git listed it. A removal names it, so a checkout that moved since is refused. */
  head?: string;
  /** Git has it locked (git worktree lock), with the reason given, if any. */
  locked?: string;
  /** Git still lists it, but its folder is gone. */
  missing?: boolean;
  /** Files changed, staged or untracked. */
  dirty?: number;
  ignored?: CheckoutIgnored[];
  ignoredMore?: number;
  lastCommit?: { hash: string; at: string; subject: string };
  /** The newest write seen without reading the whole tree: among its changed files, its top-level entries and git's own records for it. */
  lastWriteAt?: string;
  /** Commits on it that the default branch does not have (0: merged). */
  ahead?: number;
  /** Of those, the commits no other branch or remote branch has. */
  own?: number;
  /** Why git's facts about it are missing: it was not asked in time, or could not be read. Nothing is assumed then. */
  unchecked?: string;
  pool?: 'spare' | 'held';
  recovery?: boolean;
  team?: CheckoutTeam;
  /** Sessions that have it as their working folder, live ones first. */
  sessions: CheckoutSession[];
  /** Ended sessions left out of `sessions`. */
  endedMore: number;
  /** Live sessions in it that can write, or may (unknown counts). Two or more is the warning. */
  writers: number;
  /** Why it cannot be removed here, in plain words. Empty: Remove is offered. */
  blockers: string[];
}

/**
 * A folder in one of the project's worktree folders that git does not list as a worktree: what a removal that stopped
 * part-way left. One that is empty, or holds nothing but links, can be removed from the app (each link as a link, then
 * the folder only if nothing is left in it). One that holds files is listed only.
 */
export interface CheckoutLeftover {
  recovery?: boolean;
  path: string;
  /** The worktree folder it sits in. */
  root: string;
  lastWriteAt?: string;
  /** Top-level entries in it (links counted, never followed). */
  entries: number;
  /** Top-level links in it (a node_modules junction, usually). */
  links: string[];
  /** Empty, or every entry in it is a link. */
  removable: boolean;
}

export interface ProjectCheckouts {
  projectId: string;
  name: string;
  root: string;
  defaultBranch?: string;
  /** When git was last asked about this project's checkouts. */
  checkedAt?: string;
  /** Why this project's checkouts could not be listed this time. */
  error?: string;
  checkouts: Checkout[];
  leftovers: CheckoutLeftover[];
}

/** A checkout in which two or more live sessions can write. Nothing is stopped; it is said. */
export interface SharedCheckout {
  path: string;
  projectId?: string;
  projectName?: string;
  sessions: CheckoutSession[];
}

export interface CheckoutInventory {
  /** When the sessions were read (now). Git's facts carry their own time per project. */
  at: string;
  /** Git is being asked again behind this answer. */
  refreshing: boolean;
  projects: ProjectCheckouts[];
  shared: SharedCheckout[];
  /** Recovery records without a listed checkout or leftover folder. Never offer removal. */
  recoveries?: { path: string; branch: string }[];
}

/** What was removed and what was left. */
export interface CheckoutRemoval {
  removed: string;
  /** A worktree's branch, which is kept. */
  branch?: string;
  /** Links removed as links before the folder went (their targets were not touched). */
  links: string[];
  /** It was a leftover folder git did not list, not a worktree. */
  leftover?: true;
}

/**
 * The install snapshots, as System says them: how many, how much room, and what `release.mjs prune` would free. The app
 * only reads this; pruning is a command the owner runs (scripts/release-prune.mjs holds the rules for both).
 */
export type SnapshotReport =
  | {
      available: true;
      at: string;
      dir: string;
      /** How many of the newest automatic snapshots the plan keeps. */
      keep: number;
      snapshots: number;
      /** Taken by an install (pre-install): the only ones a prune deletes. */
      automatic: number;
      /** Taken by hand with a label: always kept. */
      named: number;
      bytes: number;
      /** What else is in the folder (restore points, bundles): never touched. */
      otherEntries: number;
      otherBytes: number;
      /** False while some sizes are still unknown: the figures are then lower bounds. */
      measured: boolean;
      /** A newer measurement is being made behind this answer. */
      measuring?: boolean;
      prune: { count: number; bytes: number };
      /** The kept ones, counted by why: newest, named, pinned, rollback, uncommitted, otherCheckout, link. */
      kept: Record<string, number>;
      /** Only present when the release CLI is installed beside the reporter. */
      command?: string;
    }
  | { available: false; at: string; reason: string; folderMissing?: boolean; measuring?: boolean };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Why a checkout cannot be removed from the app, each reason in plain words; none means Remove may be offered. The rule
 * (upgrade plan 1.6): not the main checkout, clean, its branch merged into the default branch or with no commits that are
 * only its own, and no session in it. Stricter where a mistake would cost something: files git ignores count as content
 * unless they are links (git would delete them with the folder), a session whose liveness is unknown counts as in it, a
 * team's worktree is left while its team exists, and facts git did not give are never assumed.
 */
export function removalBlockers(c: Pick<Checkout, 'main' | 'missing' | 'locked' | 'unchecked' | 'dirty' | 'ignored' | 'ignoredMore' | 'ahead' | 'own' | 'head' | 'branch' | 'team' | 'pool' | 'sessions'>, defaultBranch?: string): string[] {
  if (c.pool) return ['Lattice Aspect is keeping this working copy for agents. You can’t remove it here.'];
  if (c.main) return ['It is the project\'s main checkout.'];
  const out: string[] = [];
  if (c.missing) out.push('Its folder is gone; git still lists it (git worktree prune clears the entry).');
  if (c.unchecked) out.push(`Git could not be asked about it (${c.unchecked}).`);
  if (c.locked !== undefined) out.push(`Git has it locked${c.locked ? ` (${c.locked})` : ''}.`);
  if (!c.head) out.push('It has no commit yet.');
  if (!c.missing && !c.unchecked) {
    if (c.dirty === undefined) out.push('Whether it holds uncommitted changes is not known.');
    else if (c.dirty > 0) out.push(`${plural(c.dirty, 'file')} in it ${c.dirty === 1 ? 'is' : 'are'} changed or not committed.`);
    const kept = (c.ignored ?? []).filter((i) => !i.link);
    if (kept.length || c.ignoredMore) out.push(`It holds files git ignores (${kept.slice(0, 4).map((i) => i.path).join(', ')}${kept.length > 4 || c.ignoredMore ? ', and more' : ''}); git would delete them with it.`);
    // a team's worktree starts from a snapshot commit of the project that is on no other branch: that one commit is not a teammate's work
    const snapshotOnly = !!c.team?.startingSnapshot && c.own === 1;
    if (c.ahead === undefined && c.own === undefined) out.push('Whether its branch is merged is not known.');
    else if (c.ahead !== 0 && c.own !== 0 && !snapshotOnly) out.push(c.own === undefined ? `Its ${c.branch ? 'branch' : 'detached HEAD'} has ${plural(c.ahead ?? 0, 'commit')} that ${defaultBranch ?? 'the default branch'} does not have.` : `Its ${c.branch ? 'branch' : 'detached HEAD'} has ${plural(c.own, 'commit')} that no other branch has.`);
  }
  if (c.team?.exists) out.push(`It is @${c.team.handle ?? 'a teammate'}'s worktree in the team "${c.team.name ?? 'unnamed'}"${c.team.archived ? ' (archived)' : ''}; it stays while the team exists.`);
  const present = c.sessions.filter((s) => s.state !== 'ended');
  if (present.length) out.push(`${present.slice(0, 3).map((s) => s.title).join(', ')}${present.length > 3 ? ` and ${present.length - 3} more` : ''} ${present.length === 1 ? 'has' : 'have'} it as ${present.length === 1 ? 'its' : 'their'} working folder${present.some((s) => !s.live) ? ' (not known to have ended)' : ''}.`);
  return out;
}

/** The two-writers warning for one checkout, as the notice and the section say it. */
export function sharedWords(s: Pick<SharedCheckout, 'path' | 'sessions'>): { title: string; body: string } {
  const names = s.sessions.map((x) => x.title), folder = s.path.split(/[\\/]/).filter(Boolean).pop() ?? s.path;
  return {
    title: `${names.length === 2 ? 'Two' : names.length} agents can write in ${folder}`,
    body: `${names.slice(0, 4).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more` : ''} have ${s.path} as their working folder and can change files there. Nothing was stopped. System, Checkouts shows who is where.`,
  };
}
