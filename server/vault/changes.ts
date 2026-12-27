import fs from 'node:fs';
import type { MemoryService } from '../memory.js';
import type { VaultService } from '../vault.js';
import type { VaultVersion } from './history.js';
import { VAULT_WHO } from './types.js';
import { coded } from '../lib/http.js';
import { newId } from '../lib/ids.js';
import { resolveUnderRoot } from '../lib/paths.js';
import { RUNTIME_NAME, runtimeLabel } from '../../shared/identity.js';
import type { Backend } from '../../shared/unified.js';
import { isOwner, type Principal } from '../../shared/trust.js';
import {
  CHANGE_KIND_LABEL, VAULT_CHANGES_LIMITS as L, directNamed, directWords, whoWords,
  type VaultApproval, type VaultBaseline, type VaultChangeKind, type VaultChangeRow, type VaultChangeState, type VaultChangesView, type VaultChangeWho,
  type VaultCommit, type VaultDiff, type VaultDirect, type VaultDiscard, type VaultGitState, type VaultHistoryEntry, type VaultNoteGroup, type VaultText, type VaultTurnRef,
} from '../../shared/vault-changes.js';
import { ownerRef, type VaultApprovals } from './approvals.js';
import { blobBytes, commitBlobs, commitTimes, finishIndex, headBlobId, headBlobs, plainNotePath, pushVault, trackedPaths, repoChanges, sha256, storeBlob, vaultGitState, vaultRepo } from './vault-git.js';

/**
 * Vault changes (owner, 2026-11-10; shared/vault-changes.ts): every change to a note of the owner's vault, in two modes.
 *
 * Without git (the vault is not in a repository the app commits to): the changes the app recorded in the memory queue (a
 * proposal waiting for him, one applied at once by his standing choice, one he applied himself, an agent's direct edit),
 * one row per note however many changes reached it, from the version the first of them replaced (the vault's history
 * store, server/vault/history.ts) to the note now. Approving records that he has looked (approvals.ts) and writes nothing
 * to the vault. Undoing a change he approved, here or in Memory review, is a new change on top ("put back by you").
 *
 * With git (vault-git.ts): read like GitHub Desktop. Changes is every note that differs from HEAD, each diff from HEAD to
 * the note now, so what he reads is what the commit will hold. The changes the app recorded since the note's last commit
 * keep their agents' marks; what no record explains (his own edits in Obsidian, a program or agent writing the file
 * directly) is shown and said to be changed outside Agentic OS. An approval keeps the exact bytes he approved in git's
 * object store and commits those, whatever is on disk by then; a refusal keeps the approval, not committed, with Commit.
 *
 * A record of a kind or state this build does not know is shown as "changed"; one with no id or no note is counted. A
 * note that cannot be read just now is never treated as removed or approved. Every read is bounded.
 */

const WHO = VAULT_WHO.app('vault-changes');
const CASELESS = process.platform === 'win32' || process.platform === 'darwin';
const keyOf = (p: string) => { const s = p.replace(/\\/g, '/'); return CASELESS ? s.toLowerCase() : s; };
const str = (v: unknown, max = 4000): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);
const titleOf = (p: string) => (p.split('/').pop() ?? p).replace(/\.(md|markdown|txt)$/i, '');
const folderOf = (p: string) => p.split('/').slice(0, -1).join('/');
/** A runtime in words as Memory review writes it (its callsign when the crew names are on). */
const runtimeName = (r: string) => (r in RUNTIME_NAME ? runtimeLabel(r as Backend) : r);

const unique = (xs: string[]) => [...new Set(xs.filter(Boolean))];
const bounded = (text: string, exists = true): VaultText => ({ text: text.slice(0, L.textChars), exists, truncated: text.length > L.textChars });
const EMPTY: VaultText = { text: '', exists: false, truncated: false };
const time = (iso: string | undefined) => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : 0; };
const UNREADABLE = (p: string) => `${p} could not be read just now (another program may hold it). It is not treated as removed, and it cannot be approved until it can be read.`;
const OUTSIDE: Record<NonNullable<VaultNoteGroup['outside']>, string> = {
  all: 'Changed outside Lattice Aspect: no change the app recorded explains this (your own edit, or a program or agent writing the file directly). It is all shown here, and it is what a commit of this note would hold.',
  before: 'Part of this diff changed outside Lattice Aspect, before the changes listed above (between the last commit and the first of them). It is shown here and goes into a commit of this note.',
  after: 'Part of this diff changed outside Lattice Aspect, after the last change listed above. It is shown here and goes into a commit of this note.',
  both: 'Parts of this diff changed outside Lattice Aspect, before and after the changes listed above. They are shown here and go into a commit of this note.',
};

/** The kinds a record may name for itself; anything else is "changed", with what it said kept. */
const KIND_ALIASES: Record<string, VaultChangeKind> = { append: 'append', section: 'section', create: 'new-note', new: 'new-note', 'new-note': 'new-note', direct: 'direct', edit: 'direct', edited: 'direct', 'direct-edit': 'direct', remove: 'removed', removed: 'removed', delete: 'removed', deleted: 'removed', changed: 'changed' };

/** A row with what the undo and the History need beyond what the page is sent. */
interface Row extends VaultChangeRow { undoable: boolean; undoneAt?: string; appliedAt?: string; undoVersionId?: string | null }

/**
 * One queue record as a change, or undefined when it has no id or no note. Read defensively: the record may come from a
 * newer build or another branch, so every field is checked and an unknown kind or state is kept as "changed".
 */
export function changeRow(raw: unknown, coveredBy: (id: string) => string | undefined = () => undefined): Row | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const id = str(r.id, 200), at0 = str(r.targetNotePath, 1024) ?? str(r.path, 1024) ?? str(r.notePath, 1024);
  if (!id || !at0) return undefined;
  const path = at0.replace(/\\/g, '/');
  const explicit = str(r.kind, 40) ?? str(r.change, 40);
  let kind: VaultChangeKind, kindRaw: string | undefined;
  if (explicit !== undefined) {
    kind = KIND_ALIASES[explicit.toLowerCase()] ?? 'changed';
    if (!(explicit.toLowerCase() in KIND_ALIASES)) kindRaw = explicit;
  } else if (r.remove === true || r.removed === true) kind = 'removed';
  else if (r.create === true) kind = 'new-note';
  else if (typeof r.section === 'string' && r.section) kind = 'section';
  else if (typeof r.proposedText === 'string') kind = 'append';
  else kind = 'changed';
  const status = str(r.status, 40) ?? '';
  const appliedBy = str(r.appliedBy, 40), appliedTo = str(r.appliedTo, 40), appliedAt = str(r.appliedAt, 40);
  const versionId = typeof r.versionId === 'string' ? r.versionId.slice(0, 200) : r.versionId === null ? null : undefined;
  let state: VaultChangeState;
  if (status === 'proposed' || status === 'approved') state = 'waiting';
  else if (status === 'stale') state = 'stale';
  else if (status === 'rejected') state = 'rejected';
  else if (status === 'undone') state = 'undone';
  // an applier this build does not know claims nothing about who changed the note; a direct change's own record says (below)
  else if (status === 'applied') state = appliedBy === 'standing' ? 'applied-at-once' : appliedBy === undefined || appliedBy === 'owner' ? 'applied-by-you' : appliedBy === 'direct' ? 'during-turn' : 'changed';
  else state = 'changed';
  const written = (status === 'applied' && appliedTo !== 'scratch') || (state === 'changed' && (typeof versionId === 'string' || appliedAt !== undefined));
  const approvalId = coveredBy(id);
  const by = r.by as Record<string, unknown> | undefined, source = r.source as Record<string, unknown> | undefined;
  let who: VaultChangeWho;
  if (by && typeof by === 'object') {
    if (by.kind === 'agent' && str(by.id)) who = { kind: 'agent', id: str(by.id, 100)!, runtime: str(by.runtime, 40) ?? '', title: str(by.title, 160) ?? '' };
    else if (by.kind === 'owner' || by.kind === 'user') who = { kind: 'owner' };
    else who = { kind: 'other', name: str(by.title, 160) ?? str(by.name, 160) ?? str(by.kind, 40) ?? 'Someone' };
  } else if (source && typeof source === 'object' && source.origin === 'user') who = { kind: 'owner' };
  else who = { kind: 'other', name: (source && str(source.name, 160)) || 'Someone' };
  // a change made directly while a Trusted agent's turn ran (MemoryService.recordDirect): what happened to the note, and
  // who the record credits: an author only when that agent's own calls named the note, never the first of several
  let direct: VaultDirect | undefined;
  const d = r.direct as Record<string, unknown> | undefined;
  if (d && typeof d === 'object') {
    const turns = (v: unknown): VaultTurnRef[] => (Array.isArray(v) ? v : []).filter((t): t is Record<string, unknown> => !!t && typeof t === 'object' && !!str((t as Record<string, unknown>).id)).slice(0, 8).map((t) => ({ id: str(t.id, 100)!, runtime: str(t.runtime, 40) ?? '', title: str(t.title, 160) ?? '' }));
    const unfinished = d.unfinished === true, change = d.change === 'created' || d.change === 'removed' ? d.change : 'changed';
    direct = { change, during: turns(d.during), by: unfinished ? [] : turns(d.by), ...(d.together === true ? { together: true as const } : {}), ...(unfinished ? { unfinished: true as const } : {}) };
    kind = change === 'created' ? 'new-note' : change === 'removed' ? 'removed' : 'changed';
    kindRaw = undefined;
    if (status === 'applied') state = direct.by.length && !unfinished ? 'edited-directly' : 'during-turn';
    who = direct.by.length === 1 && !unfinished ? { kind: 'agent', ...direct.by[0]! } : { kind: 'other', name: directWords(direct, runtimeName) };
  }
  const section = typeof r.section === 'string' ? r.section.slice(0, 300) : r.section === null ? null : undefined;
  const detail = str(r.statusDetail, 600);
  const undoVersionId = typeof r.undoVersionId === 'string' ? r.undoVersionId.slice(0, 200) : r.undoVersionId === null ? null : undefined;
  return {
    id, path, title: titleOf(path), folder: folderOf(path), kind, ...(kindRaw ? { kindRaw } : {}), who,
    at: (written ? appliedAt : undefined) ?? str(r.createdAt, 40) ?? str(r.updatedAt, 40) ?? '',
    reason: str(r.reason, 2000) ?? '', state, status, ...(section !== undefined ? { section } : {}), ...(versionId !== undefined ? { versionId } : {}),
    written, approved: state === 'applied-by-you' || !!approvalId, ...(approvalId ? { approvalId } : {}), ...(detail ? { detail } : {}),
    undoable: status === 'applied' && appliedTo === 'canonical' && typeof versionId === 'string',
    ...(str(r.undoneAt, 40) ? { undoneAt: str(r.undoneAt, 40)! } : {}),
    ...(appliedAt ? { appliedAt } : {}),
    ...(undoVersionId !== undefined ? { undoVersionId } : {}),
    ...(direct ? { direct } : {}),
  };
}

/** What the page is sent of a row (the undo's own facts stay here). */
const shown = ({ undoable: _u, undoneAt: _d, appliedAt: _a, undoVersionId: _v, ...row }: Row): VaultChangeRow => row;

export interface ChangesFilter {
  /** A state, or "needs-you" (waiting or could not be applied), or "unreviewed" (in the vault, not approved yet). */
  state?: VaultChangeState | 'needs-you' | 'unreviewed';
  /** An agent's id or runtime, or "owner". */
  agent?: string;
  /** Part of the note's path. */
  note?: string;
  since?: string;
  limit?: number;
}

export interface ApproveInput { notes: Array<{ path: string; hash: string | null; changes?: string[] }>; summary: string; description?: string }
export interface DiscardInput { path: string; hash: string | null; changes?: string[] }

interface Group extends VaultNoteGroup { rows: Row[]; text?: VaultText; headText?: VaultText; repoPath?: string }
type Where = { top?: string; prefix?: string; outside?: string; why?: string };

export class VaultChanges {
  /** Git calls one at a time: two approvals never interleave their staging and commits. */
  private gitChain: Promise<unknown> = Promise.resolve();
  /** The repository state, read at most once per few seconds however many panels ask. */
  private gitCache?: { at: number; state: Promise<VaultGitState> };

  constructor(private readonly deps: { memory: MemoryService; vault: VaultService; approvals: VaultApprovals; now?: () => number }) {}

  private nowIso(): string { return new Date((this.deps.now ?? Date.now)()).toISOString(); }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.gitChain.then(work, work);
    this.gitChain = next.catch(() => undefined);
    return next;
  }

  /** Whether the vault is in a git repository the app commits to (vault-git.ts vaultRepo). */
  private where(): Promise<Where> {
    const root = this.deps.vault.available ? this.deps.vault.root : null;
    return root ? vaultRepo(root) : Promise.resolve({});
  }

  /**
   * Every queue record as a change, and on top of them, without git, each undo of a change he approved as a change of its
   * own ("put back by you"): his Discard in History, and an Undo in Memory review. Newest first.
   */
  private all(): { rows: Row[]; unreadable: number } {
    const rows: Row[] = [];
    let unreadable = 0;
    const covered = (id: string) => this.deps.approvals.coveredBy(id);
    const raws: Row[] = [];
    for (const raw of this.deps.memory.list() as unknown[]) {
      const row = changeRow(raw, covered);
      if (row) raws.push(row); else unreadable++;
    }
    rows.push(...raws);
    const discarded = new Set<string>();
    for (const d of this.deps.approvals.listDiscards()) {
      d.undone.forEach((id) => discarded.add(id));
      if (!d.fromApproval) continue;
      const approvalId = covered(d.id), summary = this.deps.approvals.approval(d.fromApproval)?.summary;
      rows.push({ id: d.id, path: d.path, title: titleOf(d.path), folder: folderOf(d.path), kind: 'restored', who: { kind: 'owner' }, at: d.at, reason: `You discarded changes you had approved${summary ? ` in “${summary}”` : ''}.`, state: 'put-back', status: 'put-back', versionId: d.baselineVersionId ?? null, written: true, approved: !!approvalId, ...(approvalId ? { approvalId } : {}), undoable: false });
    }
    // an Undo in Memory review of a change he had approved: the note no longer reads as he approved it
    for (const r of raws) {
      if (r.state !== 'undone' || !r.approvalId || discarded.has(r.id)) continue;
      const id = `undo:${r.id}`, approvalId = covered(id), summary = this.deps.approvals.approval(r.approvalId)?.summary;
      rows.push({ id, path: r.path, title: r.title, folder: r.folder, kind: 'restored', who: { kind: 'owner' }, at: r.undoneAt ?? r.at, reason: `You undid in Memory review a change you had approved${summary ? ` in “${summary}”` : ''}.`, state: 'put-back', status: 'put-back', versionId: r.undoVersionId ?? null, written: true, approved: !!approvalId, ...(approvalId ? { approvalId } : {}), undoable: false });
    }
    rows.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
    return { rows, unreadable };
  }

  private versionsOf(path: string): VaultVersion[] {
    if (!plainNotePath(path)) return [];
    try { return this.deps.vault.versions(WHO, path); } catch { return []; }
  }

  private versionText(v: VaultVersion | undefined): VaultText | undefined {
    if (!v) return undefined;
    if (!v.existed) return EMPTY;
    try {
      const bytes = this.deps.vault.history?.content(v);
      return bytes ? bounded(bytes.toString('utf8')) : undefined;
    } catch { return undefined; }
  }

  /** The note now: its text (bounded) and the hash of its bytes. Unknown when the vault cannot say: a lock, any error but not found. */
  private current(path: string): { hash: string | null; exists: boolean; unknown?: true; text?: VaultText } {
    if (!this.deps.vault.available || !plainNotePath(path)) return { hash: null, exists: false, unknown: true };
    try {
      const n = this.deps.vault.readNote(WHO, path, { partial: true, maxBytes: L.textChars });
      return { hash: n.hash, exists: true, text: { text: n.raw, exists: true, truncated: !!n.truncated } };
    } catch (error) {
      return (error as { code?: string }).code === 'NOT_FOUND' ? { hash: null, exists: false } : { hash: null, exists: false, unknown: true };
    }
  }

  /** A note's text by the hash of its bytes: the note now when it matches, else a version the history kept. */
  private textByHash(path: string, hash: string | null): VaultText | undefined {
    if (hash === null) return EMPTY;
    const now = this.current(path);
    if (now.exists && now.hash === hash) return now.text;
    return this.versionText(this.versionsOf(path).find((v) => v.existed && v.hash === hash));
  }

  /** The version the first unapproved change replaced: where the note's diff starts (without git). */
  private baselineOf(first: Row, versions: VaultVersion[]): VaultBaseline | null {
    if (typeof first.versionId === 'string') {
      const v = versions.find((x) => x.id === first.versionId);
      return v ? { versionId: v.id, hash: v.hash, existed: v.existed } : null;
    }
    return first.kind === 'new-note' ? { versionId: null, hash: null, existed: false } : null;
  }

  /** Without git: the notes with changes the app recorded that he has not approved, newest first, at most VAULT_CHANGES_LIMITS.notes. */
  private appGroups(rows: Row[]): Group[] {
    const by = new Map<string, Row[]>();
    for (const r of rows) if (r.written && !r.approved && r.state !== 'undone') by.set(keyOf(r.path), [...(by.get(keyOf(r.path)) ?? []), r]);
    const out: Group[] = [];
    for (const list of by.values()) {
      const changes = [...list].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
      const newest = changes[changes.length - 1]!, path = newest.path;
      const baseline = this.baselineOf(changes[0]!, this.versionsOf(path));
      const now = this.current(path);
      const mark: VaultNoteGroup['mark'] = now.unknown ? 'unreadable' : baseline?.existed === false ? (now.exists ? 'new' : 'changed') : now.exists ? 'changed' : 'removed';
      out.push({ path, title: titleOf(path), folder: folderOf(path), mark, changes: changes.map(shown), rows: changes, baseline, current: { hash: now.hash, exists: now.exists, ...(now.unknown ? { unreadable: true as const } : {}) }, at: newest.at, source: 'app', ...(now.text ? { text: now.text } : {}) });
    }
    return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, L.notes);
  }

  /** The approval of a note that waits to be committed (pending or refused), unless a later approval of the note supersedes it. */
  private pendingFor(key: string): VaultApproval | undefined {
    const list = this.deps.approvals.listApprovals();
    for (let i = list.length - 1; i >= 0; i--) {
      const a = list[i]!;
      if (!a.notes.some((n) => keyOf(n.path) === key)) continue;
      return a.commit?.state === 'pending' || a.commit?.state === 'failed' ? a : undefined;
    }
    return undefined;
  }

  /**
   * With git: every note under the vault that differs from HEAD, from HEAD to the note now. The changes the app recorded
   * after the note's last commit are its rows (an Undo of a committed change counts, as it reverses what HEAD holds);
   * what they do not explain is `outside`. Newest first, at most VAULT_CHANGES_LIMITS.notes, and the cut is said. A git read
   * that fails is said too, never shown as a state: a note whose last-commit side could not be read is marked so. The app's
   * changes to notes git does not track (an ignored folder, a nested repository) are listed as well, kept in Agentic OS.
   */
  private async repoGroups(top: string, prefix: string, rows: Row[]): Promise<{ groups: Group[]; problem?: string; cut?: { shown: number; total: number } }> {
    const listed = await repoChanges(top, prefix);
    if (listed.error) return { groups: [], problem: `Git could not list what changed (${listed.error}), so nothing is shown here; refresh to try again.` };
    const mtime = (p: string) => { if (!plainNotePath(p)) return (this.deps.now ?? Date.now)(); try { return fs.statSync(resolveUnderRoot(this.deps.vault.root!, p)).mtimeMs; } catch { return (this.deps.now ?? Date.now)(); } };
    const picked = listed.changes.map((c) => ({ c, m: mtime(c.path) })).sort((a, b) => b.m - a.m).slice(0, L.notes);
    // HEAD's bytes as a checkout writes them, read for the notes the app has records of (the others show theirs in the diff)
    const recorded = new Set(rows.map((r) => keyOf(r.path)));
    const heads = await headBlobs(top, picked.map((x) => x.c.repoPath), new Set(picked.filter((x) => recorded.has(keyOf(x.c.path))).map((x) => x.c.repoPath)));
    const problems: string[] = heads ? [] : ['Git could not read the last commit\'s versions of these notes, so their diffs cannot be shown and they cannot be approved until it can; refresh to try again.'];
    const ours = new Set(this.deps.approvals.listApprovals().flatMap((a) => (a.commit?.state === 'committed' ? [a.commit.hash] : [])));
    const commits = await commitTimes(top, picked.map((x) => x.c.repoPath), ours);
    // which of the app's records are in HEAD already: those this panel committed (its approvals say exactly which), and
    // those older than a commit made elsewhere (his own, in GitHub Desktop); an undo counts once the change it undid was in
    const committedHere = (r: Row) => { const a = r.approvalId ? this.deps.approvals.approval(r.approvalId) : undefined; return a?.commit?.state === 'committed' || a?.commit?.state === 'none-needed'; };
    const waitingHere = (r: Row) => { const a = r.approvalId ? this.deps.approvals.approval(r.approvalId) : undefined; return a?.commit?.state === 'pending' || a?.commit?.state === 'failed'; };
    const out: Group[] = [];
    for (const { c, m } of picked) {
      const key = keyOf(c.path), when = commits.get(c.repoPath) ?? { any: 0, foreign: 0 };
      // HEAD's bytes as a checkout writes them (headBlobs), so they compare like with like with the disk and the kept versions
      const head = heads ? heads.get(c.repoPath) ?? null : undefined;
      const headHash = head?.bytes ? sha256(head.bytes) : null;
      const versions = this.versionsOf(c.path), version = (r: Row) => (typeof r.versionId === 'string' ? versions.find((v) => v.id === r.versionId) : undefined);
      const inHead = (r: Row) => committedHere(r) || (!waitingHere(r) && time(r.appliedAt ?? r.at) <= when.foreign);
      // an undo is a change of its own while HEAD still holds what the undone change wrote
      const undoShows = (r: Row) => { const v = version(r); return !!v && head !== undefined && v.replacedBy === headHash; };
      const recs = rows.filter((r) => keyOf(r.path) === key && r.state !== 'put-back' && (r.state === 'undone' ? undoShows(r) : r.written && !inHead(r)))
        .sort((a, b) => time(a.state === 'undone' ? a.undoneAt : a.at) - time(b.state === 'undone' ? b.undoneAt : b.at) || a.id.localeCompare(b.id));
      const now = this.current(c.path);
      const mark: VaultNoteGroup['mark'] = now.unknown ? 'unreadable' : head === undefined ? 'changed' : !head ? (now.exists ? 'new' : 'changed') : now.exists ? 'changed' : 'removed';
      let outside: VaultNoteGroup['outside'];
      if (head === undefined) outside = undefined;
      else if (!recs.length) outside = 'all';
      else if (!now.unknown) {
        const first = recs[0]!, last = recs[recs.length - 1]!, vf = version(first), vl = version(last);
        const startsAt = vf ? (first.state === 'undone' ? vf.replacedBy : vf.existed ? vf.hash : null) : undefined;
        const endsAt = vl ? (last.state === 'undone' ? (vl.existed ? vl.hash : null) : vl.replacedBy) : undefined;
        const before = startsAt !== undefined && startsAt !== headHash, after = endsAt !== undefined && endsAt !== (now.exists ? now.hash : null);
        outside = before && after ? 'both' : before ? 'before' : after ? 'after' : undefined;
      }
      const waiting = this.pendingFor(key);
      const pending = waiting && waiting.notes.some((n) => keyOf(n.path) === key && n.after.hash === (now.exists ? now.hash : null)) ? waiting.id : undefined;
      const newest = recs[recs.length - 1];
      out.push({
        path: c.path, title: titleOf(c.path), folder: folderOf(c.path), mark, changes: recs.map(shown), rows: recs,
        baseline: { versionId: null, hash: headHash, existed: !!head }, current: { hash: now.hash, exists: now.exists, ...(now.unknown ? { unreadable: true as const } : {}) },
        at: newest ? (newest.state === 'undone' ? newest.undoneAt ?? newest.at : newest.at) : new Date(m).toISOString(), source: 'git',
        ...(outside ? { outside } : {}), ...(c.conflicted ? { conflicted: true as const } : {}), ...(pending ? { pending } : {}), ...(head === undefined ? { headUnknown: true as const } : {}),
        ...(now.text ? { text: now.text } : {}), ...(head === null ? { headText: EMPTY } : head?.bytes ? { headText: bounded(head.bytes.toString('utf8')) } : {}), repoPath: c.repoPath,
      });
    }
    // the app's changes to notes git neither lists nor tracks (an ignored folder, a nested repository): kept in Agentic OS
    const listedKeys = new Set(listed.changes.map((c) => keyOf(c.path)));
    const loose = this.appGroups(rows).filter((g) => !listedKeys.has(keyOf(g.path)));
    if (loose.length) {
      const asGit = (p: string) => (prefix ? `${prefix}/${p}` : p);
      const tracked = await trackedPaths(top, loose.map((g) => asGit(g.path)).filter(plainNotePath));
      if (tracked) { for (const g of loose) if (!tracked.has(asGit(g.path).toLowerCase())) out.push({ ...g, untracked: true }); }
      else problems.push('Git could not say which notes it tracks, so changes the app made to notes git may not track are not shown.');
    }
    return { groups: out.sort((a, b) => b.at.localeCompare(a.at)), ...(problems.length ? { problem: problems.join(' ') } : {}), ...(listed.changes.length > picked.length ? { cut: { shown: picked.length, total: listed.changes.length } } : {}) };
  }

  private async groups(rows: Row[], where?: Where): Promise<{ groups: Group[]; mode: 'app' | 'git'; problem?: string; cut?: { shown: number; total: number }; where: Where }> {
    const w = where ?? await this.where();
    if (w.top) return { ...(await this.repoGroups(w.top, w.prefix ?? '', rows)), mode: 'git', where: w };
    return { groups: this.appGroups(rows), mode: 'app', where: w };
  }

  /** GET /api/vault/changes: what is waiting, the notes to approve, and every change the filter matches. */
  async view(filter: ChangesFilter = {}): Promise<VaultChangesView> {
    const { rows, unreadable } = this.all();
    const proposed = rows.filter((r) => r.state === 'waiting' || r.state === 'stale');
    const g = await this.groups(rows);
    const notes = g.groups.map(({ rows: _r, text: _t, headText: _h, repoPath: _p, ...x }) => x);
    const matched = rows.filter((r) => r.state !== 'put-back' && matches(r, filter));
    const limit = Math.max(1, Math.min(filter.limit ?? L.rowsDefault, L.rows));
    const store = this.deps.approvals.unavailable || this.deps.approvals.recovery ? { ...(this.deps.approvals.unavailable ? { unavailable: this.deps.approvals.unavailable } : {}), ...(this.deps.approvals.recovery ? { recovery: this.deps.approvals.recovery } : {}) } : undefined;
    return {
      at: this.nowIso(), mode: g.mode, ...(g.problem ? { gitProblem: g.problem } : {}), ...(g.cut ? { cut: g.cut } : {}),
      vault: { available: this.deps.vault.available, history: !!this.deps.vault.history },
      counts: { proposed: proposed.length, notes: notes.length, changes: notes.reduce((n, x) => n + x.changes.length, 0), approvals: this.deps.approvals.listApprovals().length },
      proposed: proposed.map(shown),
      notes,
      rows: matched.slice(0, limit).map(shown),
      truncated: matched.length > limit,
      unreadable,
      ...(store ? { store } : {}),
    };
  }

  /** Whether "Discard changes" can put a note back now, and why not: the queue's undo rules, said before trying. */
  private discardCheck(g: Group, versions: VaultVersion[]): { ok: boolean; why?: string } {
    if (g.mark === 'unreadable') return { ok: false, why: UNREADABLE(g.path) };
    if (!this.deps.vault.available || !this.deps.vault.history) return { ok: false, why: 'The vault or its history store is not available here, so nothing can be put back.' };
    if (!g.rows.length) return { ok: false, why: 'No change the app recorded is behind this, so the app keeps no earlier version to put back. Open the note, or use your git tool, to change it.' };
    const stray = g.rows.find((r) => !r.undoable);
    if (stray?.state === 'put-back') return { ok: false, why: 'You put this note back yourself, after approving its changes. Approve it to keep it as it is now, or open the note to change it.' };
    if (stray?.state === 'undone') return { ok: false, why: 'This note shows an undo of a change you committed. Approve it to commit the note as it is now, or open the note to change it.' };
    if (stray?.direct) return { ok: false, why: `${directWords(stray.direct, runtimeName)}, and no copy of the note as it was before was kept, so it cannot be put back. Open the note to change it yourself.` };
    if (stray) return { ok: false, why: `One of these changes (${CHANGE_KIND_LABEL[stray.kind]}, by ${whoWords(stray.who, runtimeName)}) was not written by a proposal the app applied and can undo, so the app cannot put this note back. Open the note to change it yourself.` };
    const missing = g.rows.find((r) => !versions.some((v) => v.id === r.versionId));
    if (missing) return { ok: false, why: 'A version these changes replaced is no longer in the vault\'s history (its limits drop the oldest), so the note cannot be put back.' };
    const last = versions.find((v) => v.id === g.rows[g.rows.length - 1]!.versionId)!;
    if ((g.current.exists ? g.current.hash : null) !== last.replacedBy) return { ok: false, why: `${g.path} ${g.current.exists ? 'changed' : 'was removed'} after the last of these changes, so putting it back would lose that. Nothing would be written.` };
    return { ok: true };
  }

  private async group(path: string): Promise<Group | undefined> {
    return (await this.groups(this.all().rows)).groups.find((g) => keyOf(g.path) === keyOf(path));
  }

  /**
   * GET /api/vault/changes/note: a note in Changes. Without git, from the version before its unapproved changes to the note
   * now; with git, from HEAD to the note now, with what changed outside Agentic OS said.
   */
  async noteDiff(path: string): Promise<VaultDiff> {
    const g = await this.group(path);
    if (!g) throw coded(`No changes to ${path} are waiting for your approval.`, 'NOT_FOUND');
    const versions = this.versionsOf(g.path), notes: string[] = [];
    let before: VaultText | null = null;
    if (g.source === 'git') {
      before = g.headText ?? null;
      // a note the app has no record of: HEAD's side is read for its diff only, now
      if (!before && !g.headUnknown && g.baseline?.existed && g.repoPath) {
        const where = await this.where();
        const one = where.top ? await headBlobs(where.top, [g.repoPath]) : undefined;
        const bytes = one?.get(g.repoPath)?.bytes;
        if (bytes) before = bounded(bytes.toString('utf8'));
      }
      if (g.headUnknown || (!before && g.baseline?.existed)) notes.push('Git could not read the last commit\'s version of this note, so the diff cannot be shown and it cannot be approved until it can. This is the note as it is now; refresh to try again.');
    }
    else if (!g.baseline) notes.push('No earlier version of this note was kept, so there is nothing to compare with. This is the note as it is now.');
    else if (!g.baseline.existed) before = EMPTY;
    else {
      before = this.versionText(versions.find((v) => v.id === g.baseline!.versionId)) ?? null;
      if (!before) notes.push('The earlier version of this note is no longer in the vault\'s history, so there is nothing to compare with. This is the note as it is now.');
    }
    if (g.mark === 'unreadable') return { path: g.path, title: g.title, before, after: null, note: UNREADABLE(g.path), discard: { ok: false, why: UNREADABLE(g.path) } };
    if (g.untracked) notes.push('Git does not track this note (it lies in an ignored folder or a nested repository), so it is kept in Lattice Aspect: approving it records that you looked, and no commit holds it.');
    if (g.conflicted) notes.push('Git lists this note as conflicted (unmerged, by a merge or a stash that did not apply cleanly). Settle it in your git tool; it cannot be approved until then.');
    if (g.outside) notes.push(OUTSIDE[g.outside]);
    if (g.pending) notes.push('You approved the note as it is now, and the commit has not been made yet. Commit that approval from History.');
    return { path: g.path, title: g.title, before, after: g.current.exists ? g.text ?? EMPTY : EMPTY, ...(notes.length ? { note: notes.join(' ') } : {}), discard: this.discardCheck(g, versions) };
  }

  /** GET /api/vault/changes/:id: one change, before and after. A waiting proposal: the note now against the note as it would be. */
  changeDiff(id: string): VaultDiff {
    const row = this.all().rows.find((r) => r.id === id);
    if (!row) throw coded('That change is not there.', 'NOT_FOUND');
    const raw = (this.deps.memory.list() as unknown[]).find((x) => (x as { id?: unknown })?.id === id) as Record<string, unknown> | undefined;
    const head = { path: row.path, title: row.title };
    if (row.state === 'waiting' || row.state === 'stale') {
      try {
        const p = this.deps.memory.preview(id);
        return { ...head, before: p.current || raw?.create !== true ? bounded(p.current, !(raw?.create === true && !p.current)) : EMPTY, after: bounded(p.next), stale: p.stale };
      } catch (error) {
        return { ...head, before: null, after: null, note: (error as Error).message };
      }
    }
    if (typeof row.versionId === 'string') {
      const v = this.versionsOf(row.path).find((x) => x.id === row.versionId);
      if (v) {
        const after = v.replacedBy === null ? EMPTY : this.textByHash(row.path, v.replacedBy) ?? null;
        return { ...head, before: this.versionText(v) ?? null, after, ...(after ? {} : { note: 'What this change wrote is no longer kept: the note changed since and the history dropped that version.' }) };
      }
    }
    const was = str(raw?.originalExcerpt, L.textChars), next = str(raw?.proposedText, L.textChars);
    if (was === undefined && next === undefined) return { ...head, before: null, after: null, note: 'This change kept nothing to compare.' };
    return { ...head, before: bounded(was ?? ''), after: bounded(next ?? ''), note: 'Only the part of the note this change touched: the whole note was not kept for it.' };
  }

  /** The notes he ticked, checked against what he looked at: there, readable, not waiting on a commit, the same bytes and changes. */
  private pick(input: ApproveInput, groups: Group[], said: string): Group[] {
    const map = new Map(groups.map((g) => [keyOf(g.path), g] as const));
    const seen = new Set<string>(), picked: Group[] = [];
    for (const n of input.notes) {
      const k = keyOf(n.path);
      if (seen.has(k)) continue;
      seen.add(k);
      const g = map.get(k);
      if (!g) throw coded(`${n.path} has no changes waiting for your approval now (approved, discarded or undone already). Look at the list again; ${said}`, 'CONFLICT');
      if (g.mark === 'unreadable') throw coded(`${UNREADABLE(g.path)} ${said[0]!.toUpperCase()}${said.slice(1)}`, 'CONFLICT');
      if (g.pending) throw coded(`${g.path} is approved already and waits to be committed: commit that approval from History. ${said[0]!.toUpperCase()}${said.slice(1)}`, 'CONFLICT');
      if (g.conflicted) throw coded(`Git lists ${g.path} as conflicted (unmerged), so approving it would commit its conflict markers and mark it resolved. Settle it in your git tool first. ${said[0]!.toUpperCase()}${said.slice(1)}`, 'CONFLICT');
      if (g.headUnknown) throw coded(`Git could not read the last commit's version of ${g.path}, so you have not seen what a commit would change. Refresh and look again. ${said[0]!.toUpperCase()}${said.slice(1)}`, 'CONFLICT');
      const ids = g.rows.map((r) => r.id);
      if ((g.current.exists ? g.current.hash : null) !== n.hash || (n.changes && (n.changes.length !== ids.length || n.changes.some((c) => !ids.includes(c))))) throw coded(`${g.path} changed since you looked at it. Look at it again; ${said}`, 'CONFLICT');
      picked.push(g);
    }
    if (!picked.length) throw coded('Tick at least one note to approve.', 'BAD_REQUEST');
    return picked;
  }

  /** Without git: the owner's approval of the notes he ticked, recorded together and kept in Agentic OS. Writes nothing to the vault. */
  approve(by: Principal | undefined, input: ApproveInput): VaultApproval {
    this.deps.approvals.assertWritable(by, 'approves changes to his notes');
    const summary = input.summary.trim(), description = input.description?.trim();
    if (!summary) throw coded('Write a summary for the approval.', 'BAD_REQUEST');
    const picked = this.pick(input, this.appGroups(this.all().rows), 'nothing was approved.');
    const record: VaultApproval = {
      id: newId('vca'), at: this.nowIso(), by: ownerRef(by as Principal), summary: summary.slice(0, L.summary), ...(description ? { description: description.slice(0, L.description) } : {}),
      notes: picked.map((g) => ({ path: g.path, title: g.title, changes: g.rows.map((r) => r.id), before: g.baseline, after: { hash: g.current.hash, exists: g.current.exists }, agents: unique(g.rows.map((r) => whoWords(r.who, runtimeName))) })),
      commit: { state: 'kept', at: this.nowIso() },
    };
    return this.deps.approvals.addApproval(by, record);
  }

  /**
   * With git: the approval, with the exact bytes of each note he approved put into git's object store now (so a write
   * that lands later cannot enter the commit). Refused while a merge, rebase, cherry-pick or revert is in progress.
   */
  private async approveGit(by: Principal | undefined, input: ApproveInput, where: Where): Promise<VaultApproval> {
    this.deps.approvals.assertWritable(by, 'approves changes to his notes');
    const summary = input.summary.trim(), description = input.description?.trim();
    if (!summary) throw coded('Write a summary for the approval.', 'BAD_REQUEST');
    const top = where.top!, state = await vaultGitState(this.deps.vault.root);
    if (state.inProgress) throw coded(`${state.inProgress[0]!.toUpperCase()}${state.inProgress.slice(1)} is in progress in the repository, so approving would stage notes git is still settling. Finish or abort it in your git tool first. Nothing was approved.`, 'CONFLICT');
    if (state.detached) throw coded('HEAD is detached (on no branch), so a commit would belong to no branch. Check out your branch in your git tool first. Nothing was approved.', 'CONFLICT');
    const { groups } = await this.repoGroups(top, where.prefix ?? '', this.all().rows);
    const picked = this.pick(input, groups, 'nothing was approved.');
    const notes = [] as VaultApproval['notes'];
    for (const g of picked) {
      if (g.untracked) {
        notes.push({ path: g.path, title: g.title, changes: g.rows.map((r) => r.id).filter((id) => !this.deps.approvals.coveredBy(id)), before: g.baseline, after: { hash: g.current.hash, exists: g.current.exists }, agents: unique(g.rows.map((r) => whoWords(r.who, runtimeName))), untracked: true });
        continue;
      }
      const abs = resolveUnderRoot(this.deps.vault.root!, g.path);
      let blob: string | null = null;
      if (g.current.exists) {
        let bytes: Buffer;
        try { bytes = fs.readFileSync(abs); } catch { throw coded(`${UNREADABLE(g.path)} Nothing was approved.`, 'CONFLICT'); }
        if (sha256(bytes) !== g.current.hash) throw coded(`${g.path} changed since you looked at it. Look at it again; nothing was approved.`, 'CONFLICT');
        blob = await storeBlob(top, g.repoPath!, bytes);
      } else if (fs.existsSync(abs)) throw coded(`${g.path} changed since you looked at it. Look at it again; nothing was approved.`, 'CONFLICT');
      const was = await headBlobId(top, g.repoPath!);
      notes.push({ path: g.path, title: g.title, changes: g.rows.map((r) => r.id).filter((id) => !this.deps.approvals.coveredBy(id)), before: g.baseline, after: { hash: g.current.hash, exists: g.current.exists }, agents: unique([...g.rows.map((r) => whoWords(r.who, runtimeName)), ...(g.outside ? ['outside Lattice Aspect'] : [])]), repoPath: g.repoPath!, beforeBlob: was?.oid ?? null, blob });
    }
    const tracked = notes.some((n) => !n.untracked);
    const record: VaultApproval = { id: newId('vca'), at: this.nowIso(), by: ownerRef(by as Principal), summary: summary.slice(0, L.summary), ...(description ? { description: description.slice(0, L.description) } : {}), notes, commit: tracked ? { state: 'pending', at: this.nowIso() } : { state: 'kept', at: this.nowIso() } };
    return this.deps.approvals.addApproval(by, record);
  }

  /**
   * POST /api/vault/changes/approve: without git the approval, kept in Agentic OS; with git the approval and one commit of
   * exactly the bytes he approved. The approval stands whatever git does; a refusal is kept with it, not committed.
   */
  async approveAndCommit(by: Principal | undefined, input: ApproveInput): Promise<{ approval: VaultApproval; warning?: string }> {
    this.deps.approvals.assertWritable(by, 'approves changes to his notes');
    const where = await this.where();
    if (!where.top) return { approval: this.approve(by, input) };
    return this.serial(async () => {
      const approval = await this.approveGit(by, input, where);
      return approval.commit?.state === 'kept' ? { approval } : this.commitNow(by, approval.id, false);
    });
  }

  /** POST /api/vault/changes/approvals/:id/commit: commit an approval git refused, or one the app ended before committing. */
  commitApproval(by: Principal | undefined, id: string): Promise<{ approval: VaultApproval; warning?: string }> {
    this.deps.approvals.assertWritable(by, 'commits his approvals');
    return this.serial(() => this.commitNow(by, id, true));
  }

  private async commitNow(by: Principal | undefined, id: string, again: boolean): Promise<{ approval: VaultApproval; warning?: string }> {
    const a = this.deps.approvals.approval(id);
    if (!a) throw coded('That approval is not there.', 'NOT_FOUND');
    const inGit = a.notes.filter((n) => !n.untracked);
    if (!a.commit || a.commit.state === 'kept' || !inGit.length || inGit.some((n) => n.blob === undefined)) throw coded('This approval was made while the vault was not a git repository Lattice Aspect commits to, so it was kept in Lattice Aspect only and has nothing kept to commit.', 'CONFLICT');
    if (a.commit.state !== 'failed' && a.commit.state !== 'pending') throw coded('This approval is not waiting to be committed.', 'CONFLICT');
    const list = this.deps.approvals.listApprovals(), later = list.slice(list.indexOf(a) + 1).find((x) => x.commit?.state !== 'stale' && x.notes.some((n) => a.notes.some((m) => keyOf(m.path) === keyOf(n.path))));
    if (again && later) throw coded(`A later approval ("${later.summary}") holds ${a.notes.find((m) => later.notes.some((n) => keyOf(n.path) === keyOf(m.path)))!.path} as you approved it then; commit that one instead.`, 'CONFLICT');
    const root = this.deps.vault.available ? this.deps.vault.root : null;
    const where = root ? await vaultRepo(root) : {};
    if (!root || !where.top) throw coded(where.outside ? `The vault lies inside the git repository at ${where.outside}, but ${where.why}, so Lattice Aspect does not commit there.` : 'The vault folder is not a git repository now, so nothing can be committed.', 'CONFLICT');
    const commit: VaultCommit = await commitBlobs(root, inGit.map((n) => ({ repoPath: n.repoPath ?? n.path, blob: n.blob ?? null, ...(n.beforeBlob !== undefined ? { beforeBlob: n.beforeBlob } : {}) })), a.summary, a.description, () => this.nowIso());
    this.gitCache = undefined;
    const res = this.deps.approvals.setCommit(by, a.id, commit);
    return { approval: res.approval, ...(res.saved ? {} : { warning: res.message }) };
  }

  /** GET /api/vault/changes/git: the repository the vault lies in (read-only git calls), at most once per 4 seconds. */
  gitState(): Promise<VaultGitState> {
    const now = Date.now();
    if (!this.gitCache || now - this.gitCache.at > 4000) {
      const ours = new Set(this.deps.approvals.listApprovals().flatMap((a) => (a.commit?.state === 'committed' ? [a.commit.hash] : [])));
      this.gitCache = { at: now, state: vaultGitState(this.deps.vault.available ? this.deps.vault.root : null, ours) };
    }
    return this.gitCache.state;
  }

  /** POST /api/vault/changes/push: plain `git push` to the branch's upstream, the owner's own click. */
  async push(by: Principal | undefined, tip?: string): Promise<{ ok: boolean; message: string; signIn?: boolean; moved?: true }> {
    if (!isOwner(by)) throw coded('Only the owner, at the PC or on a paired device, pushes his vault. Nothing was pushed.', 'FORBIDDEN');
    return this.serial(async () => {
      // the commit he was shown as the tip, compared only: commits made since are not pushed without his seeing them
      if (tip) {
        this.gitCache = undefined;
        const state = await this.gitState();
        const same = !!state.head && (state.head.startsWith(tip) || tip.startsWith(state.head));
        if (!same) return { ok: false, moved: true as const, message: `New commits were made since you looked: Push would now send ${state.ahead ?? 0} commit${state.ahead === 1 ? '' : 's'} to ${state.upstream ?? 'the upstream'}${state.pushForeign ? `, ${state.pushForeign} of them made outside this panel` : ''}. Nothing was pushed; look again, then push.` };
      }
      const r = await pushVault(this.deps.vault.available ? this.deps.vault.root : null);
      this.gitCache = undefined;
      return r;
    });
  }

  /**
   * POST /api/vault/changes/approvals/:id/index: finishes what a commit could not, setting git's index for its notes to what
   * HEAD holds, only where the index still holds the version before the commit.
   */
  finishCommitIndex(by: Principal | undefined, id: string): Promise<{ approval: VaultApproval; left: Array<{ path: string; why: string }> }> {
    this.deps.approvals.assertWritable(by, 'finishes his commits');
    return this.serial(async () => {
      const a = this.deps.approvals.approval(id);
      if (!a) throw coded('That approval is not there.', 'NOT_FOUND');
      const c = a.commit;
      if (c?.state !== 'committed' || !c.indexPending?.length) throw coded('This approval has nothing left to finish.', 'CONFLICT');
      const root = this.deps.vault.available ? this.deps.vault.root : null;
      if (!root) throw coded('The vault is not available here.', 'UNAVAILABLE');
      const items = c.indexPending.map((p) => ({ repoPath: p, beforeBlob: a.notes.find((n) => (n.repoPath ?? n.path).toLowerCase() === p.toLowerCase())?.beforeBlob ?? null }));
      const r = await finishIndex(root, items);
      // still held by another program: kept as pending; changed since by something else: no longer this commit's to set
      const held = r.left.filter((x) => !/changed since the commit/.test(x.why));
      const pendingNow = held.map((x) => x.path);
      const base = (c.warning ?? '').replace(/ ?Git's index could not be set for [\s\S]*Finish it from History\./, '').trim();
      const warn = [base, pendingNow.length ? `Git's index could not be set for ${pendingNow.join(', ')} (another program held it: ${held[0]!.why}). Until it is, a commit made in GitHub Desktop or a terminal would take ${pendingNow.length === 1 ? 'that note' : 'those notes'} back to the version before this commit. Finish it from History.` : ''].filter(Boolean).join(' ');
      const { indexPending: _was, warning: _said, ...rest } = c;
      const next: VaultCommit = { ...rest, ...(pendingNow.length ? { indexPending: pendingNow } : {}), ...(warn ? { warning: warn } : {}) };
      this.gitCache = undefined;
      return { approval: this.deps.approvals.setCommit(by, a.id, next).approval, left: r.left };
    });
  }

  /** Undoes a list of the queue's changes newest first through its own undo; one that cannot be undone stops it. */
  private undoChain(list: Row[]): { undone: string[]; message?: string } {
    const undone: string[] = [];
    let message: string | undefined;
    for (const r of [...list].sort((x, y) => y.at.localeCompare(x.at) || y.id.localeCompare(x.id))) {
      try {
        this.deps.memory.undo(r.id);
        undone.push(r.id);
      } catch (error) {
        const e = error as Error & { code?: string };
        if (!undone.length) throw coded(e.message, e.code ?? 'CONFLICT');
        message = `${undone.length} of ${list.length} changes were put back; the next could not be: ${e.message}`;
        break;
      }
    }
    return { undone, ...(message ? { message } : {}) };
  }

  /**
   * POST /api/vault/changes/discard: puts a note back as it was before the changes the app recorded for it, newest first
   * through the queue's own undo, only while the note is still what they left. With git, what changed outside Agentic OS
   * before them stays, and the note stays listed for that.
   */
  async discard(by: Principal | undefined, input: DiscardInput): Promise<{ discard: VaultDiscard; warning?: string }> {
    this.deps.approvals.assertWritable(by, 'discards changes to his notes');
    const g = await this.group(input.path);
    if (!g) throw coded(`No changes to ${input.path} are waiting for your approval now. Look at the list again; nothing was written.`, 'CONFLICT');
    const ids = g.rows.map((r) => r.id);
    if ((g.current.exists ? g.current.hash : null) !== input.hash || (input.changes && (input.changes.length !== ids.length || input.changes.some((c) => !ids.includes(c))))) throw coded(`${g.path} changed since you looked at it. Look at it again; nothing was written.`, 'CONFLICT');
    const check = this.discardCheck(g, this.versionsOf(g.path));
    if (!check.ok) throw coded(check.why!, 'CONFLICT');
    const { undone, message } = this.undoChain(g.rows);
    const after = this.current(g.path);
    const record: VaultDiscard = { id: newId('vcd'), at: this.nowIso(), by: ownerRef(by as Principal), path: g.path, title: g.title, undone, complete: undone.length === ids.length, beforeHash: g.current.exists ? g.current.hash : null, afterHash: after.exists ? after.hash : null, agents: unique(g.rows.map((r) => whoWords(r.who, runtimeName))), ...(message ? { message } : {}) };
    const saved = this.deps.approvals.addDiscard(by, record);
    return { discard: record, ...(saved.saved ? {} : { warning: saved.message }) };
  }

  /**
   * POST /api/vault/changes/history/:id/discard: discards changes he approved to one note, newest first through the
   * queue's own undo, only while the note is still what he approved. The note put back is a new change on top, listed
   * under Changes again (with git, because it differs from HEAD); nothing committed is rewritten.
   */
  discardApproved(by: Principal | undefined, approvalId: string, path: string): { discard: VaultDiscard; warning?: string } {
    this.deps.approvals.assertWritable(by, 'discards changes to his notes');
    const a = this.deps.approvals.approval(approvalId);
    const n = a?.notes.find((x) => keyOf(x.path) === keyOf(path));
    if (!a || !n) throw coded('That note is not in this approval.', 'NOT_FOUND');
    if (a.commit?.state === 'stale') throw coded(`This approval was not committed (${n.path} was committed elsewhere first), so its changes are back under Changes: discard them there.`, 'CONFLICT');
    if (this.deps.approvals.listDiscards().some((d) => d.fromApproval === a.id && keyOf(d.path) === keyOf(n.path))) throw coded(`The changes to ${n.path} in this approval were discarded already.`, 'CONFLICT');
    const rows = this.all().rows, changes = n.changes.map((id) => rows.find((r) => r.id === id));
    if (!changes.length || changes.some((r) => !r || !r.undoable)) throw coded(`Not every change to ${n.path} in this approval was written by a proposal the app applied and can undo (or one was undone since), so the app cannot put it back. Open the note to change it yourself.`, 'CONFLICT');
    const now = this.current(n.path);
    if (now.unknown) throw coded(UNREADABLE(n.path), 'CONFLICT');
    if ((now.exists ? now.hash : null) !== (n.after.exists ? n.after.hash : null)) throw coded(`${n.path} changed since you approved it. Approve or discard its newer changes under Changes first; nothing was written.`, 'CONFLICT');
    const versions = this.versionsOf(n.path), list = changes as Row[];
    if (list.some((r) => !versions.some((v) => v.id === r.versionId))) throw coded('A version these changes replaced is no longer in the vault\'s history (its limits drop the oldest), so the note cannot be put back.', 'CONFLICT');
    const { undone, message } = this.undoChain(list);
    const first = (this.deps.memory.list() as unknown[]).find((x) => (x as { id?: unknown }).id === undone[0]) as { undoVersionId?: unknown } | undefined;
    const after = this.current(n.path);
    const record: VaultDiscard = {
      id: newId('vcd'), at: this.nowIso(), by: ownerRef(by as Principal), path: n.path, title: n.title, undone, complete: undone.length === list.length,
      beforeHash: now.exists ? now.hash : null, afterHash: after.exists ? after.hash : null, agents: n.agents, ...(message ? { message } : {}),
      fromApproval: a.id, baselineVersionId: typeof first?.undoVersionId === 'string' ? first.undoVersionId : null,
    };
    const saved = this.deps.approvals.addDiscard(by, record);
    return { discard: record, ...(saved.saved ? {} : { warning: saved.message }) };
  }

  /** GET /api/vault/changes/history: the approvals, the discards, what he applied himself and what was undone, newest first. */
  history(limit: number = L.historyDefault): VaultHistoryEntry[] {
    const out: VaultHistoryEntry[] = [];
    for (const a of this.deps.approvals.listApprovals()) out.push({ id: a.id, kind: 'approval', at: a.at, summary: a.summary, ...(a.description ? { description: a.description } : {}), notes: a.notes.map((n) => ({ path: n.path, title: n.title, mark: n.before?.existed === false ? 'new' : n.after.exists ? 'changed' : 'removed' })), agents: unique(a.notes.flatMap((n) => n.agents ?? [])), by: a.by, ...(a.commit ? { commit: a.commit } : {}) });
    const discarded = new Set<string>();
    for (const d of this.deps.approvals.listDiscards()) {
      d.undone.forEach((id) => discarded.add(id));
      out.push({ id: d.id, kind: 'discard', at: d.at, summary: d.complete ? `Discarded the changes to ${d.title}` : `Discarded ${d.undone.length} change${d.undone.length === 1 ? '' : 's'} to ${d.title}`, ...(d.message ? { description: d.message } : {}), notes: [{ path: d.path, title: d.title, mark: 'changed' }], agents: d.agents ?? [], by: d.by });
    }
    for (const r of this.all().rows) {
      const note = { path: r.path, title: r.title, mark: r.kind === 'new-note' ? 'new' as const : 'changed' as const };
      if (r.state === 'applied-by-you' && r.written) out.push({ id: r.id, kind: 'applied', at: r.at, summary: `Applied ${CHANGE_KIND_LABEL[r.kind]} to ${r.title}`, ...(r.reason ? { description: r.reason } : {}), notes: [note], agents: [whoWords(r.who, runtimeName)] });
      else if (r.state === 'undone' && !discarded.has(r.id)) out.push({ id: r.id, kind: 'undone', at: r.undoneAt ?? r.at, summary: r.direct ? `Undid the change made to ${r.title} during a turn` : `Undid ${CHANGE_KIND_LABEL[r.kind]} to ${r.title}`, ...(r.reason ? { description: r.reason } : {}), notes: [note], agents: [whoWords(r.who, runtimeName)] });
    }
    return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, Math.max(1, Math.min(limit, L.history)));
  }

  /** GET /api/vault/changes/history/:id: one note of a History entry, before and after as that entry recorded it. */
  async historyDiff(id: string, path?: string): Promise<VaultDiff> {
    const a = this.deps.approvals.approval(id);
    if (a) {
      const n = (path ? a.notes.find((x) => keyOf(x.path) === keyOf(path)) : a.notes[0]);
      if (!n) throw coded('That note is not in this approval.', 'NOT_FOUND');
      // with git, exactly what was approved: the blobs kept at that moment
      if (n.blob !== undefined) {
        const where = await this.where();
        if (where.top) {
          const read = async (oid: string | null | undefined) => (oid ? (await blobBytes(where.top!, oid))?.toString('utf8') : '');
          const [was, now] = await Promise.all([read(n.beforeBlob), read(n.blob)]);
          return { path: n.path, title: n.title, before: was === undefined ? null : bounded(was, !!n.beforeBlob), after: now === undefined ? null : bounded(now, !!n.blob), ...(was === undefined || now === undefined ? { note: 'Git no longer holds one side of this approval.' } : {}) };
        }
      }
      const before = !n.before ? null : !n.before.existed ? EMPTY : this.versionText(this.versionsOf(n.path).find((v) => v.id === n.before!.versionId)) ?? this.textByHash(n.path, n.before.hash) ?? null;
      const after = !n.after.exists ? EMPTY : this.textByHash(n.path, n.after.hash) ?? null;
      const note = !n.before ? 'No earlier version of this note was kept when you approved it, so there is nothing to compare with.' : !before ? 'The version before these changes is no longer in the vault\'s history.' : !after ? 'The note has changed since this approval and the version you approved is no longer kept.' : undefined;
      return { path: n.path, title: n.title, before, after, ...(note ? { note } : {}) };
    }
    const d = this.deps.approvals.discard(id);
    if (d) {
      const before = this.textByHash(d.path, d.beforeHash) ?? null, after = this.textByHash(d.path, d.afterHash) ?? null;
      return { path: d.path, title: d.title, before, after, ...(before && after ? {} : { note: 'A side of this discard is no longer kept in the vault\'s history.' }) };
    }
    return this.changeDiff(id);
  }
}

function matches(r: Row, f: ChangesFilter): boolean {
  if (f.state === 'needs-you' ? !(r.state === 'waiting' || r.state === 'stale') : f.state === 'unreviewed' ? !(r.written && !r.approved && r.state !== 'undone') : f.state && r.state !== f.state) return false;
  if (f.agent) {
    const named = r.direct ? directNamed(r.direct) : r.who.kind === 'agent' ? [r.who] : [];
    if (f.agent === 'owner' ? r.who.kind !== 'owner' : !named.some((t) => t.id === f.agent || t.runtime === f.agent)) return false;
  }
  if (f.note && !r.path.toLowerCase().includes(f.note.toLowerCase())) return false;
  if (f.since && r.at < f.since) return false;
  return true;
}
