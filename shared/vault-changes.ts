/**
 * Vault changes (owner, 2026-11-10: "a vault approval section built so I can review what changes are made without digging
 * through files directly", then "have it act like a git commit and push ... review the changes, in what file, and what it
 * was before the change and post change"). What the service says about every change to a note of the owner's vault that
 * the app knows of (server/vault/changes.ts), and the line diff the panel draws (client/src/panels/VaultChangesPanel.tsx).
 *
 * The changes come from the memory queue: a proposal waiting for him, one the app applied at once by his standing
 * choice, one he applied himself, and a direct edit by an agent he set to Trusted (recorded in the same queue by the
 * other branch). A kind or state this build does not know is shown as "changed", never dropped.
 *
 * An approval is the owner's own record that he has looked at the changes to some notes, like a commit: a summary, an
 * optional description and, for each note, the version before and after. The note as he last approved it is where the
 * next diff starts. Nothing here runs git or pushes anything.
 */

export const VAULT_CHANGE_KINDS = ['append', 'section', 'new-note', 'direct', 'removed', 'restored', 'changed'] as const;
export type VaultChangeKind = (typeof VAULT_CHANGE_KINDS)[number];
export const CHANGE_KIND_LABEL: Record<VaultChangeKind, string> = { append: 'added at the end', section: 'a section replaced', 'new-note': 'a new note', direct: 'edited directly', removed: 'removed', restored: 'put back as it was', changed: 'changed' };

/** put-back: the owner discarded changes he had approved, so the note differs from his approval (and its commit): a new change on top. */
export const VAULT_CHANGE_STATES = ['waiting', 'stale', 'applied-at-once', 'applied-by-you', 'edited-directly', 'during-turn', 'put-back', 'undone', 'rejected', 'changed'] as const;
export type VaultChangeState = (typeof VAULT_CHANGE_STATES)[number];
export const CHANGE_STATE_LABEL: Record<VaultChangeState, string> = { waiting: 'waiting for you', stale: 'could not be applied', 'applied-at-once': 'applied at once', 'applied-by-you': 'applied by you', 'edited-directly': 'changed directly', 'during-turn': 'changed during a turn', 'put-back': 'put back by you', undone: 'undone', rejected: 'rejected', changed: 'changed' };

/** Who made a change: the owner from his own page, an agent the app runs (from the service's own record), or a name as filed. */
export type VaultChangeWho = { kind: 'owner' } | { kind: 'agent'; id: string; runtime: string; title: string } | { kind: 'other'; name: string };

/** One change to one note, as the queue holds it. */
export interface VaultChangeRow {
  id: string;
  /** Vault-relative, forward slashes. */
  path: string;
  title: string;
  folder: string;
  kind: VaultChangeKind;
  /** The kind as the record wrote it, when it is one this build does not know. */
  kindRaw?: string;
  who: VaultChangeWho;
  /** When it reached the vault (applied), else when it was filed. */
  at: string;
  reason: string;
  state: VaultChangeState;
  /** The queue's own status, as written. */
  status: string;
  section?: string | null;
  /** The version the vault's history kept of what this change replaced. */
  versionId?: string | null;
  /** It is in the vault (applied there, or an agent's direct edit), so it is something to approve. */
  written: boolean;
  /** The owner has seen it: he applied it himself, or an approval of his covers it. */
  approved: boolean;
  approvalId?: string;
  /** A change made directly while a Trusted agent's turn ran: what happened and which turns the record names. */
  direct?: VaultDirect;
  /** What the service last said about it (a refusal, how it was applied). */
  detail?: string;
}

/** The kept version a note's diff starts from: what the first change since his last approval replaced. */
export interface VaultBaseline { versionId: string | null; hash: string | null; existed: boolean }

/**
 * A note with changes he has not approved yet: one row however many changes reached it. Without git (source 'app'):
 * the changes the app recorded, from the version the first of them replaced to the note now. With the vault in a git
 * repository (source 'git'): every note that differs from HEAD, from HEAD to the note now, as GitHub Desktop shows it;
 * the changes the app recorded since the note's last commit keep their agents' marks, and what no record explains is
 * said to be changed outside Agentic OS (`outside`).
 */
export interface VaultNoteGroup {
  path: string;
  title: string;
  folder: string;
  /** unreadable: the note could not be read just now (a lock, any error but not found): never treated as removed or approved. */
  mark: 'new' | 'changed' | 'removed' | 'unreadable';
  /** Oldest first. */
  changes: VaultChangeRow[];
  /** Null: no earlier version of the note was kept, so there is nothing to compare with. With git: HEAD's version. */
  baseline: VaultBaseline | null;
  current: { hash: string | null; exists: boolean; unreadable?: true };
  /** The newest change's time. */
  at: string;
  source: 'app' | 'git';
  /** With git, what of the diff no change the app recorded explains: all of it, or a part before or after those changes. */
  outside?: 'all' | 'before' | 'after' | 'both';
  /** With git: a merge left this note conflicted. */
  conflicted?: true;
  /** Approved already, not committed yet (git refused, or the app ended first): commit that approval from History. */
  pending?: string;
  /** With git: a note git does not track (an ignored folder, a nested repository) that the app changed: kept in Agentic OS. */
  untracked?: true;
  /** With git: the last commit's version could not be read, so the diff cannot be shown and the note cannot be approved. */
  headUnknown?: true;
}

export interface VaultChangesView {
  at: string;
  /** 'git': the vault is in a git repository the app commits to, and Changes is what differs from HEAD. */
  mode: 'app' | 'git';
  /** Said when git could not list the changes, so the list may be short. */
  gitProblem?: string;
  /** The list holds the most recently changed notes only: how many it shows of how many differ. */
  cut?: { shown: number; total: number };
  vault: { available: boolean; history: boolean };
  counts: { proposed: number; notes: number; changes: number; approvals: number };
  /** Waiting for him, not written yet: proposed, approved but not applied, or could not be applied. */
  proposed: VaultChangeRow[];
  /** Notes with changes he has not approved, newest first. */
  notes: VaultNoteGroup[];
  /** Every change the filter matched, newest first. */
  rows: VaultChangeRow[];
  /** The limit cut the list of rows. */
  truncated: boolean;
  /** Queue records with no id or no note, which cannot be shown as a change: counted, never dropped silently. */
  unreadable: number;
  /** The approvals store's own state: a newer build's file, or one set aside. */
  store?: { unavailable?: string; recovery?: string };
}

/** One side of a diff: the text, bounded. */
export interface VaultText { text: string; exists: boolean; truncated: boolean }

/** Before and after for a note, a change, or a note as an approval recorded it. */
export interface VaultDiff {
  path: string;
  title: string;
  /** Null: no earlier version was kept, so there is nothing to compare with. */
  before: VaultText | null;
  /** Null: the version after is no longer kept (the note changed since and its history dropped that version). */
  after: VaultText | null;
  /** Said plainly in the panel: why one side is missing, or that the sides are excerpts. */
  note?: string;
  /** For a note in Changes: whether "Discard changes" can put it back, and why not. */
  discard?: { ok: boolean; why?: string };
  /** For a waiting proposal: the note changed under it, so applying would be refused until it is re-based. */
  stale?: boolean;
}

export type VaultOwnerRef = { kind: 'user' } | { kind: 'device'; id: string };

export interface VaultApprovalNote {
  path: string;
  title: string;
  changes: string[];
  before: VaultBaseline | null;
  after: { hash: string | null; exists: boolean };
  /** Who made the changes, in words ("Claude · Builder"). */
  agents: string[];
  /** With git: the note's path as git names it, and the blob ids of the bytes before (HEAD's) and the bytes he approved. */
  repoPath?: string;
  beforeBlob?: string | null;
  blob?: string | null;
  /** A note git does not track: kept in Agentic OS, never committed. */
  untracked?: true;
}

/**
 * What became of an approval in the vault's git repository (owner, 2026-11-10: "It should also make a real git commit
 * yes"): committed (its hash and the paths it held), no commit needed (the notes did not differ from HEAD), or failed with
 * git's own message (it can be committed again). Absent: the vault was not a git repository then.
 */
export type VaultCommit =
  /** differs: notes the commit holds otherwise than approved (a pre-commit hook staged them); indexPending: notes whose
   * index entry could not be set after the commit (another program held the index), to finish from History. */
  | { state: 'committed'; at: string; hash: string; paths: string[]; warning?: string; differs?: string[]; indexPending?: string[] }
  /** Not committed: these notes were committed elsewhere since he approved them; committing would take them back. */
  | { state: 'stale'; at: string; message: string; paths: string[] }
  | { state: 'none-needed'; at: string }
  | { state: 'failed'; at: string; message: string }
  /** Approved with the vault in git, the commit not made yet (it is made next, or the app ended first): it can be committed. */
  | { state: 'pending'; at: string }
  /** The vault was not a git repository the app commits to when he approved: kept in Agentic OS only. */
  | { state: 'kept'; at: string };

/** The repository the vault lies in, as the panel shows it (read-only git calls). */
export interface VaultGitState {
  repo: boolean;
  top?: string;
  branch?: string;
  detached?: boolean;
  head?: string;
  unborn?: boolean;
  /** Absent: no upstream, so nothing about pushing is shown. */
  upstream?: string;
  ahead?: number;
  behind?: number;
  /** A merge, rebase, cherry-pick or revert in progress: git will refuse a commit. */
  inProgress?: string;
  /** The vault lies inside a repository the app never commits to, and why (its top is the home folder or a drive's root,
   * it has no commit yet, or it tracks nothing of the vault). */
  outside?: string;
  outsideWhy?: string;
  /** The vault folder is the repository's top level (otherwise Push sends a larger repository's whole branch). */
  topIsVault?: boolean;
  /** Of the commits Push would send, how many this panel did not make. */
  pushForeign?: number;
}

/** The owner's approval of the changes to some notes, like a commit. */
export interface VaultApproval {
  id: string;
  at: string;
  by: VaultOwnerRef;
  summary: string;
  description?: string;
  notes: VaultApprovalNote[];
  commit?: VaultCommit;
}

/** "Discard changes" for one note: the changes undone, newest first, and whether all of them were. */
export interface VaultDiscard {
  id: string;
  at: string;
  by: VaultOwnerRef;
  path: string;
  title: string;
  undone: string[];
  complete: boolean;
  /** The note's bytes before and after the discard, by hash, so the History can show what it did. */
  beforeHash: string | null;
  afterHash: string | null;
  agents: string[];
  message?: string;
  /** Discarding changes he had approved: the approval, and the version the first undo replaced (the note as approved). */
  fromApproval?: string;
  baselineVersionId?: string | null;
}

export type VaultHistoryKind = 'approval' | 'discard' | 'applied' | 'undone';
export interface VaultHistoryEntry {
  id: string;
  kind: VaultHistoryKind;
  at: string;
  summary: string;
  description?: string;
  notes: Array<{ path: string; title: string; mark: 'new' | 'changed' | 'removed' | 'unreadable' }>;
  agents: string[];
  /** The owner's own act (a device when it came through the remote door). */
  by?: VaultOwnerRef;
  /** An approval's commit in the vault's git repository. */
  commit?: VaultCommit;
}

export const VAULT_CHANGES_LIMITS = { rows: 500, rowsDefault: 200, notes: 200, history: 500, historyDefault: 200, summary: 200, description: 2000, approveNotes: 200, textChars: 256 * 1024 } as const;

/** Who, in words: "You", "Claude · Builder", or the name as filed. */
/** One agent's turn as a direct change's record names it (the runtime and the conversation's title). */
export interface VaultTurnRef { id: string; runtime: string; title: string }
/**
 * A change made directly while a Trusted agent's turn ran (server/vault/direct-writes.ts, MemoryService.recordDirect): what
 * happened to the note, the turns that ran, and the turns whose own completed calls named the note (`by`: one is the
 * author; several ran at once and which one cannot be told; none claims no author). unfinished: since a turn an earlier run
 * of the app never saw end.
 */
export interface VaultDirect { change: 'changed' | 'created' | 'removed'; during: VaultTurnRef[]; by: VaultTurnRef[]; together?: true; unfinished?: true }

const turnName = (t: VaultTurnRef, runtimeName: (runtime: string) => string) => [runtimeName(t.runtime), t.title].filter(Boolean).join(' · ');
/**
 * Who changed a note directly, in the words Memory review uses (client/src/components/MemoryProposal.tsx filedBy): "by" only
 * when that agent's own calls named the note, every agent named when turns overlapped, and no author claimed otherwise.
 */
export function directWords(d: VaultDirect, runtimeName: (runtime: string) => string = (r) => r): string {
  const during = d.during.map((t) => turnName(t, runtimeName)), by = d.unfinished ? [] : d.by.map((t) => turnName(t, runtimeName));
  if (d.unfinished) return `Changed since the turn${during.length > 1 ? 's' : ''} of ${during.join(' and ')} that did not finish (who changed it cannot be told)`;
  if (by.length === 1) return `Changed directly by ${by[0]}`;
  if (by.length > 1) return `Changed directly while ${by.join(' and ')} ran at once (which one cannot be told)`;
  return d.together ? `Changed while ${during.join(' and ')} ran at once (who changed it cannot be told)` : `Changed during the turn of ${during[0] ?? 'an agent'} (who changed it cannot be told)`;
}
/** The agents a direct change's record names: its authors when its calls named the note, else the turns that ran. */
export const directNamed = (d: VaultDirect): VaultTurnRef[] => (!d.unfinished && d.by.length ? d.by : d.during);

export function whoWords(who: VaultChangeWho, runtimeName: (runtime: string) => string = (r) => r): string {
  if (who.kind === 'owner') return 'You';
  if (who.kind === 'agent') return [runtimeName(who.runtime), who.title].filter(Boolean).join(' · ');
  return who.name || 'Someone';
}

/** The summary line GitHub Desktop would pre-fill, in the app's words. */
export function defaultSummary(notes: ReadonlyArray<{ title: string }>): string {
  if (!notes.length) return '';
  return notes.length === 1 ? `Update ${notes[0]!.title}` : `Update ${notes.length} notes`;
}

// ------------------------------------------------------------------------------------------------- the line diff

export interface DiffRow { t: 'ctx' | 'add' | 'del'; s: string; /** Line number before. */ a?: number; /** Line number after. */ b?: number }

/** The lines of a text: line endings normalised; a final line break makes no empty last line. */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const EQ = 0, DEL = 1, INS = 2;

/** Myers' O(ND) shortest edit script, or undefined past `maxD` edits (the caller then replaces the whole middle). */
function myers(a: readonly string[], b: readonly string[], maxD: number): number[] | undefined {
  const n = a.length, m = b.length;
  if (!n) return new Array<number>(m).fill(INS);
  if (!m) return new Array<number>(n).fill(DEL);
  const max = n + m, off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= Math.min(max, maxD); d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice(off - d, off + d + 1));
        return backtrack(trace, n, m);
      }
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  return undefined;
}

function backtrack(trace: Int32Array[], n: number, m: number): number[] {
  const ops: number[] = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d - 1]!, at = (k: number) => prev[k + d - 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK), prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push(EQ); x--; y--; }
    ops.push(prevK === k + 1 ? INS : DEL);
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) { ops.push(EQ); x--; y--; }
  return ops.reverse();
}

/** Every line of before and after, in order, each kept, removed or added, with its line numbers on either side. */
export function diffLines(before: string, after: string, maxEdits = 2000): DiffRow[] {
  const A = splitLines(before), B = splitLines(after);
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a = A.slice(pre, A.length - suf), b = B.slice(pre, B.length - suf);
  const ops = myers(a, b, maxEdits) ?? [...new Array<number>(a.length).fill(DEL), ...new Array<number>(b.length).fill(INS)];
  const rows: DiffRow[] = [];
  for (let i = 0; i < pre; i++) rows.push({ t: 'ctx', s: A[i]!, a: i + 1, b: i + 1 });
  let i = 0, j = 0;
  for (const op of ops) {
    if (op === EQ) { rows.push({ t: 'ctx', s: a[i]!, a: pre + i + 1, b: pre + j + 1 }); i++; j++; }
    else if (op === DEL) { rows.push({ t: 'del', s: a[i]!, a: pre + i + 1 }); i++; }
    else { rows.push({ t: 'add', s: b[j]!, b: pre + j + 1 }); j++; }
  }
  for (let k = 0; k < suf; k++) rows.push({ t: 'ctx', s: A[A.length - suf + k]!, a: A.length - suf + k + 1, b: B.length - suf + k + 1 });
  return rows;
}

export function diffStats(rows: readonly DiffRow[]): { added: number; removed: number } {
  let added = 0, removed = 0;
  for (const r of rows) if (r.t === 'add') added++; else if (r.t === 'del') removed++;
  return { added, removed };
}

/** The changed parts with `context` lines around them; the unchanged runs between are gaps the panel can expand. */
export type DiffBlock = { t: 'rows'; rows: DiffRow[] } | { t: 'gap'; rows: DiffRow[] };
export function diffBlocks(rows: readonly DiffRow[], context = 3): DiffBlock[] {
  const keep = new Array<boolean>(rows.length).fill(false);
  rows.forEach((r, i) => { if (r.t !== 'ctx') for (let k = Math.max(0, i - context); k <= Math.min(rows.length - 1, i + context); k++) keep[k] = true; });
  const blocks: DiffBlock[] = [];
  let i = 0;
  while (i < rows.length) {
    const kept = keep[i]!;
    let j = i;
    while (j < rows.length && keep[j] === kept) j++;
    const run = rows.slice(i, j);
    // a gap of one or two lines is shown rather than folded: "show 1 line" is no help
    if (kept || run.length <= 2) {
      const last = blocks[blocks.length - 1];
      if (last?.t === 'rows') last.rows.push(...run); else blocks.push({ t: 'rows', rows: run });
    } else blocks.push({ t: 'gap', rows: run });
    i = j;
  }
  return blocks;
}

/** Side by side: each kept line on both sides; a run of removed and added lines paired left and right. */
export interface SidePair { left?: DiffRow; right?: DiffRow }
export function sideBySide(rows: readonly DiffRow[]): SidePair[] {
  const out: SidePair[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i]!;
    if (r.t === 'ctx') { out.push({ left: r, right: r }); i++; continue; }
    const dels: DiffRow[] = [], adds: DiffRow[] = [];
    while (i < rows.length && rows[i]!.t !== 'ctx') { (rows[i]!.t === 'del' ? dels : adds).push(rows[i]!); i++; }
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) out.push({ ...(dels[k] ? { left: dels[k] } : {}), ...(adds[k] ? { right: adds[k] } : {}) });
  }
  return out;
}
