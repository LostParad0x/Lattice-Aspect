import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowUpFromLine, Check, Columns2, ExternalLink, FileMinus2, FilePen, FilePlus2, GitBranch, GitCommitHorizontal, History, RefreshCw, Rows3, Search, TriangleAlert, Undo2, UserRound, X } from 'lucide-react';
import type { PanelProps } from './types';
import { vaultChangesApi } from './vault-changes-api';
import { AgentMark } from '../teams/identity';
import { slotSeed } from '../workspaces/crew';
import { dock } from '../workspaces/dock';
import { useApp } from '../store';
import { relTime, fmtDate } from '../components/ui';
import { useGlide } from '../ui/glide';
import { RUNTIME_NAME, runtimeLabel } from '@shared/identity';
import type { Backend } from '@shared/unified';
import {
  CHANGE_KIND_LABEL, CHANGE_STATE_LABEL, defaultSummary, diffBlocks, diffLines, diffStats, directNamed, directWords, sideBySide, splitLines, whoWords,
  type DiffRow, type VaultChangeRow, type VaultChangesView, type VaultChangeWho, type VaultDiff, type VaultGitState, type VaultHistoryEntry, type VaultNoteGroup,
} from '@shared/vault-changes';
import './vault-changes.css';

/**
 * Vault changes (owner, 2026-11-10: "a vault approval section built so I can review what changes are made without
 * digging through files directly", then "have it act like a git commit and push"; shared/vault-changes.ts). Read like
 * GitHub Desktop: on the left the notes with changes he has not approved (one row per note, a tick each) and the
 * proposals not written yet, with the commit box at the foot; on the right the selected note's diff, from the note as he
 * last approved it to the note now. History lists his approvals like commits. Approving writes nothing to the vault; when
 * the vault folder is a git repository it also makes one commit of exactly those notes. Push is his own click.
 *
 * Keyboard: Up and Down (or J and K) move through the list, Space ticks or unticks a note and moves on, Ctrl+Enter
 * approves the ticked notes.
 */

export type DiffMode = 'unified' | 'split';
type Tab = 'changes' | 'history';
type TimeFilter = 'any' | 'today' | 'week';
export type Selection = { kind: 'note'; path: string } | { kind: 'proposal'; id: string } | { kind: 'entry'; id: string; path?: string };

/** A runtime in words as Memory review writes it (its callsign when the crew names are on). */
const runtimeName = (r: string) => (r in RUNTIME_NAME ? runtimeLabel(r as Backend) : r);
const MARK: Record<VaultNoteGroup['mark'], { label: string; icon: ReactNode }> = { new: { label: 'New', icon: <FilePlus2 size={13} aria-hidden /> }, changed: { label: 'Changed', icon: <FilePen size={13} aria-hidden /> }, removed: { label: 'Removed', icon: <FileMinus2 size={13} aria-hidden /> }, unreadable: { label: 'Could not be read', icon: <TriangleAlert size={13} aria-hidden /> } };
/** Why a note cannot be ticked now, or undefined when it can. */
export const untickable = (n: Pick<VaultNoteGroup, 'mark' | 'pending' | 'conflicted' | 'headUnknown'>): string | undefined => (n.mark === 'unreadable' ? 'It could not be read just now, so it cannot be approved.' : n.pending ? 'Approved already; commit that approval from History.' : n.conflicted ? 'Git lists it as conflicted: resolve it in your git tool first.' : n.headUnknown ? 'Git could not read the last commit\'s version of it, so it cannot be approved until it can; refresh to try again.' : undefined);
const ENTRY_ICON: Record<VaultHistoryEntry['kind'], ReactNode> = { approval: <GitCommitHorizontal size={14} aria-hidden />, discard: <Undo2 size={14} aria-hidden />, applied: <Check size={14} aria-hidden />, undone: <Undo2 size={14} aria-hidden /> };
const notesWord = (n: number) => `${n} note${n === 1 ? '' : 's'}`;

/** Who made a change, with the agent's identity mark (the owner and a name as filed have none). */
export function Who({ who, compact }: { who: VaultChangeWho; compact?: boolean }) {
  const words = whoWords(who, runtimeName);
  return (
    <span className="vc-who" title={words}>
      {who.kind === 'agent' ? <AgentMark slot={slotSeed(`${who.runtime}:${who.id}`)} size={10} /> : who.kind === 'owner' ? <UserRound size={11} aria-hidden /> : <span className="vc-who-dot" aria-hidden />}
      {compact ? null : <span className="vc-who-name">{words}</span>}
    </span>
  );
}

/** The agents a change shows marks for: a direct change's every named agent (its authors, else the turns that ran), else who made it. */
const marksOf = (r: VaultChangeRow): VaultChangeWho[] => (r.direct ? directNamed(r.direct).map((t) => ({ kind: 'agent' as const, ...t })) : [r.who]);
const uniqueWho = (rows: readonly VaultChangeRow[]) => { const seen = new Set<string>(); return rows.flatMap(marksOf).filter((w) => { const k = JSON.stringify(w); if (seen.has(k)) return false; seen.add(k); return true; }); };

// ------------------------------------------------------------------------------------------------- the diff

/**
 * What to say when every line reads the same: nothing differs, or only the line endings (Windows and Unix) or the line
 * break at the end differ, which a commit still records unless git normalises them.
 */
export function sameTextWords(before: string, after: string): string {
  if (before === after) return 'No difference: the note reads the same before and after.';
  if (before.replace(/\r\n/g, '\n') === after.replace(/\r\n/g, '\n')) return `Only the line endings changed (${before.includes('\r\n') ? 'Windows' : 'Unix'} to ${after.includes('\r\n') ? 'Windows' : 'Unix'}); every line reads the same. A commit records the new endings unless git normalises them.`;
  return 'Only the line break at the end of the note changed; every line reads the same.';
}

/** One side of the gutter's line number. */
const No = ({ n }: { n?: number }) => <span className="vc-no">{n ?? ''}</span>;

function UnifiedRows({ rows }: { rows: DiffRow[] }) {
  return <>{rows.map((r, i) => <div key={i} className={`vc-line ${r.t}`}><No n={r.a} /><No n={r.b} /><span className="vc-sign" aria-hidden>{r.t === 'add' ? '+' : r.t === 'del' ? '−' : ' '}</span><span className="vc-text">{r.s || ' '}</span></div>)}</>;
}
function SplitRows({ rows }: { rows: DiffRow[] }) {
  return <>{sideBySide(rows).map((p, i) => (
    <div key={i} className="vc-pair">
      <div className={`vc-line ${p.left ? p.left.t : 'none'}`}><No n={p.left?.a} /><span className="vc-sign" aria-hidden>{p.left?.t === 'del' ? '−' : ' '}</span><span className="vc-text">{p.left ? p.left.s || ' ' : ''}</span></div>
      <div className={`vc-line ${p.right ? p.right.t : 'none'}`}><No n={p.right?.b} /><span className="vc-sign" aria-hidden>{p.right?.t === 'add' ? '+' : ' '}</span><span className="vc-text">{p.right ? p.right.s || ' ' : ''}</span></div>
    </div>
  ))}</>;
}

/**
 * A diff from before to after: only the changed parts with three lines around them, and "show N unchanged lines" between.
 * A new note is all added, a removed one all removed. Without an earlier version the note is shown as it is, and that is said.
 */
export function DiffView({ diff, mode, expanded = [], onExpand }: { diff: VaultDiff; mode: DiffMode; expanded?: number[]; onExpand?: (gap: number) => void }) {
  const rows = useMemo(() => (diff.before && diff.after ? diffLines(diff.before.text, diff.after.text) : []), [diff]);
  const blocks = useMemo(() => diffBlocks(rows), [rows]);
  const cut = (diff.before?.truncated || diff.after?.truncated) ? <p className="vc-note">This note is long: only its first 256 KB are compared.</p> : null;
  if (!diff.before || !diff.after) {
    const only = diff.after ?? diff.before;
    return (
      <div className="vc-diff-wrap">
        {diff.note ? <p className="vc-note vc-note-plain"><TriangleAlert size={13} aria-hidden /> {diff.note}</p> : null}
        {only ? <div className="vc-diff plain" role="table" aria-label="The note as it is">{splitLines(only.text).map((s, i) => <div key={i} className="vc-line ctx"><No n={i + 1} /><span className="vc-sign" aria-hidden> </span><span className="vc-text">{s || ' '}</span></div>)}</div> : null}
      </div>
    );
  }
  if (!rows.some((r) => r.t !== 'ctx')) return <div className="vc-diff-wrap">{diff.note ? <p className="vc-note">{diff.note}</p> : null}<p className="vc-empty-line">{sameTextWords(diff.before.text, diff.after.text)}</p></div>;
  let gap = -1;
  return (
    <div className="vc-diff-wrap">
      {diff.note ? <p className="vc-note">{diff.note}</p> : null}
      {cut}
      {mode === 'split' ? <div className="vc-split-head" aria-hidden><span>Before</span><span>After</span></div> : null}
      <div className={`vc-diff ${mode}`} role="table" aria-label={mode === 'split' ? 'Before and after, side by side' : 'Changes, before and after'}>
        {blocks.map((b, i) => {
          if (b.t === 'rows') return mode === 'split' ? <SplitRows key={i} rows={b.rows} /> : <UnifiedRows key={i} rows={b.rows} />;
          gap++;
          const g = gap;
          if (expanded.includes(g)) return mode === 'split' ? <SplitRows key={i} rows={b.rows} /> : <UnifiedRows key={i} rows={b.rows} />;
          return <button key={i} type="button" className="vc-gap" onClick={() => onExpand?.(g)}>Show {b.rows.length} unchanged line{b.rows.length === 1 ? '' : 's'}</button>;
        })}
      </div>
    </div>
  );
}

export function Stats({ diff }: { diff?: VaultDiff }) {
  if (!diff?.before || !diff.after) return null;
  const s = diffStats(diffLines(diff.before.text, diff.after.text));
  return <span className="vc-stats" aria-label={`${s.added} lines added, ${s.removed} removed`}><b className="add">+{s.added}</b><b className="del">−{s.removed}</b></span>;
}

// ------------------------------------------------------------------------------------------------- the left column

export function GitLine({ git, busy, onPush }: { git?: VaultGitState; busy?: boolean; onPush?: () => void }) {
  if (!git) return null;
  if (git.outside) return <p className="vc-git quiet">Your notes folder lies inside the git repository at {git.outside}, but {git.outsideWhy ?? 'Lattice Aspect does not commit there'}, so Lattice Aspect does not commit to it. Approvals stay in Lattice Aspect; make the notes folder a repository of its own to keep them as commits too.</p>;
  if (!git.repo) return <p className="vc-git quiet">Your notes folder isn’t a git repository, so approvals are kept in Lattice Aspect only. To keep them as commits too, make it a repository (in GitHub Desktop, File › Add local repository).</p>;
  return (
    <div className="vc-git">
      <span className="vc-branch" title={git.top}><GitBranch size={13} aria-hidden /> {git.branch ?? `detached at ${git.head ?? '?'}`}</span>
      {git.upstream ? (
        <button type="button" className={`btn sm${git.ahead ? ' primary' : ''}`} disabled={busy || !git.ahead} onClick={onPush} title={git.ahead ? `Push to ${git.upstream} (plain git push; nothing is forced)` : `Up to date with ${git.upstream}`}>
          <ArrowUpFromLine size={13} aria-hidden /> {git.ahead ? <>Push {git.upstream.split('/')[0]} <span className="vc-count">{git.ahead}</span></> : 'Up to date'}
        </button>
      ) : null}
      {git.upstream && git.ahead ? <span className="vc-git-note">{pushWords(git)}</span> : null}
      {git.inProgress ? <span className="vc-git-warn"><TriangleAlert size={12} aria-hidden /> {git.inProgress} is in progress, so nothing can be approved until you finish or abort it in your git tool.</span> : null}
      {git.detached && !git.inProgress ? <span className="vc-git-warn"><TriangleAlert size={12} aria-hidden /> HEAD is detached (on no branch), so nothing can be approved until you check out your branch in your git tool.</span> : null}
    </div>
  );
}

/** What Push would send, in words: how many commits, and how many of them this panel did not make. */
export function pushWords(git: Pick<VaultGitState, 'ahead' | 'upstream' | 'pushForeign' | 'topIsVault'>): string {
  const n = git.ahead ?? 0, foreign = git.pushForeign ?? 0;
  return `Push sends ${n} commit${n === 1 ? '' : 's'} to ${git.upstream}${foreign ? `, ${foreign === n ? 'all' : `${foreign}`} of them made outside this panel${git.topIsVault === false ? ' (the repository holds more than your notes, and the whole branch goes)' : ''}` : ''}.`;
}

export interface ChangesListProps {
  view: VaultChangesView;
  proposed: VaultChangeRow[];
  notes: VaultNoteGroup[];
  selected?: Selection;
  checked: ReadonlySet<string>;
  onSelect: (s: Selection) => void;
  onCheck: (path: string, on: boolean) => void;
  onCheckAll: (on: boolean) => void;
}

export function ChangesList({ view, proposed, notes, selected, checked, onSelect, onCheck, onCheckAll }: ChangesListProps) {
  const tickable = notes.filter((n) => !untickable(n));
  const all = tickable.length > 0 && tickable.every((n) => checked.has(n.path));
  // some ticked but not all: the head's box shows the mixed state (UI package 3, the records table's select-all)
  const some = !all && tickable.some((n) => checked.has(n.path));
  return (
    <>
      {proposed.length ? (
        <section className="vc-group" aria-label="Proposed, not applied">
          <h4>Proposed, not applied <span className="vc-count">{proposed.length}</span></h4>
          {proposed.map((p) => (
            <button key={p.id} type="button" className={`vc-row proposal${selected?.kind === 'proposal' && selected.id === p.id ? ' sel' : ''}`} onClick={() => onSelect({ kind: 'proposal', id: p.id })} aria-current={selected?.kind === 'proposal' && selected.id === p.id ? 'true' : undefined}>
              <span className="vc-row-main"><b className="vc-title">{p.title}</b><span className="vc-folder">{p.folder || 'notes folder'}</span></span>
              <span className="vc-row-meta"><Who who={p.who} compact /><span className={`badge${p.state === 'stale' ? ' warn' : ''}`}>{CHANGE_STATE_LABEL[p.state]}</span><time dateTime={p.at}>{relTime(p.at)}</time></span>
            </button>
          ))}
        </section>
      ) : null}
      <section className="vc-group" aria-label="Changed notes">
        <h4>
          {tickable.length ? <label className="vc-check" title={all ? 'Untick every note' : 'Tick every note'}><input type="checkbox" checked={all} ref={(el) => { if (el) el.indeterminate = some; }}onChange={(e) => onCheckAll(e.target.checked)} aria-label="Tick every note" /></label> : null}
          Changed notes <span className="vc-count">{notes.length}</span>
          {view.counts.changes > notes.length ? <span className="vc-faint">{view.counts.changes} changes</span> : null}
        </h4>
        {notes.length ? null : <p className="vc-empty-line">{view.gitProblem ? 'Nothing is listed while git cannot be read.' : view.mode === 'git' ? 'Every note reads as the last commit holds it.' : 'Nothing written to your notes is waiting for your approval.'}</p>}
        {notes.map((n) => {
          const sel = selected?.kind === 'note' && selected.path === n.path, why = untickable(n);
          return (
            <div key={n.path} className={`vc-row note${sel ? ' sel' : ''}${checked.has(n.path) ? ' on' : ''}`} onClick={() => onSelect({ kind: 'note', path: n.path })} aria-current={sel ? 'true' : undefined}>
              <label className="vc-check" onClick={(e) => e.stopPropagation()} title={why}><input type="checkbox" checked={!why && checked.has(n.path)} disabled={!!why} onChange={(e) => onCheck(n.path, e.target.checked)} aria-label={`Approve ${n.title}`} /></label>
              <span className={`vc-mark m-${n.mark}`} title={MARK[n.mark].label}>{MARK[n.mark].icon}</span>
              <span className="vc-row-main"><b className="vc-title">{n.title}</b><span className="vc-folder">{n.folder || 'notes folder'}{n.mark !== 'changed' ? <> · <span className="vc-mark-word">{MARK[n.mark].label.toLowerCase()}</span></> : null}{n.pending ? <> · <span className="vc-mark-word">approved, not committed</span></> : n.conflicted ? <> · <span className="vc-mark-word">conflicted</span></> : n.headUnknown ? <> · <span className="vc-mark-word">last commit could not be read</span></> : n.untracked ? <> · <span className="vc-mark-word">not tracked by git, kept in Lattice Aspect</span></> : n.outside === 'all' ? <> · changed outside Lattice Aspect</> : n.outside ? <> · partly outside Lattice Aspect</> : null}</span></span>
              <span className="vc-row-meta">
                <span className="vc-whos">{uniqueWho(n.changes).slice(0, 3).map((w, i) => <Who key={i} who={w} compact />)}{n.outside ? <Who who={{ kind: 'other', name: 'Outside Lattice Aspect' }} compact /> : null}</span>
                {n.changes.length > 1 ? <span className="vc-faint">{n.changes.length}×</span> : null}
                <time dateTime={n.at}>{relTime(n.at)}</time>
              </span>
            </div>
          );
        })}
        {view.cut ? <p className="vc-faint vc-cut">Showing the {view.cut.shown} most recently changed notes of {view.cut.total}. Approve or discard some to see the rest, or see every one in GitHub Desktop or with git status.</p> : null}
      </section>
    </>
  );
}

/**
 * Ctrl+Enter exactly (Cmd+Enter on a Mac): approve. Never with Shift or Alt, which the app's own shortcuts use
 * (Ctrl+Shift+Enter focuses a panel), so a layout chord never approves anything.
 */
export const approveChord = (e: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): boolean => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey;

/** How many notes Approve takes, of those listed: every ticked one, whatever arrived while he read (finding N10). */
export function approveCountWords(count: number, listed: number): string {
  if (!count) return '';
  if (count < listed) return `Approves ${notesWord(count)} of the ${listed} that can be approved.`;
  return count === 1 ? 'The one note that can be approved is ticked: untick it if you have not looked at it.' : `All ${count} notes that can be approved are ticked: untick any you have not looked at.`;
}

export function CommitBox({ count, listed = count, summary, placeholder, description, git, busy, onSummary, onDescription, onApprove }: { count: number; listed?: number; summary: string; placeholder: string; description: string; git?: VaultGitState; busy?: boolean; onSummary: (v: string) => void; onDescription: (v: string) => void; onApprove: () => void }) {
  const blocked = git?.inProgress ? `${git.inProgress[0]!.toUpperCase()}${git.inProgress.slice(1)} is in progress in the repository: finish or abort it in your git tool, then approve.`
    : git?.repo && git.detached ? 'HEAD is detached (on no branch), so a commit would belong to no branch: check out your branch in your git tool, then approve.' : undefined;
  const can = !busy && !blocked && count > 0 && !!(summary.trim() || placeholder);
  // no implicit submission: Enter in the summary submits the form, which approves nothing; Ctrl+Enter and the button do
  return (
    <form className="vc-commit" onSubmit={(e) => e.preventDefault()} onKeyDown={(e) => { if (approveChord(e)) { e.preventDefault(); if (can) onApprove(); } }} aria-label="Approve the ticked notes">
      <input className="vc-summary" value={summary} placeholder={placeholder || 'Summary'} maxLength={200} onChange={(e) => onSummary(e.target.value)} aria-label="Summary" />
      <textarea className="vc-desc" value={description} placeholder="Description (optional)" maxLength={2000} rows={3} onChange={(e) => onDescription(e.target.value)} aria-label="Description" />
      <button type="button" className="btn primary vc-approve" disabled={!can} title={blocked} onClick={() => { if (can) onApprove(); }}>
        <Check size={14} aria-hidden /> {count ? `Approve ${notesWord(count)}` : 'Tick notes to approve'}
      </button>
      {count && !blocked ? <p className="vc-commit-count" aria-live="polite">{approveCountWords(count, listed)}</p> : null}
      <p className="vc-commit-where">{blocked ?? (git?.repo ? <>Commits to <b>{git.branch ?? 'HEAD'}</b> exactly what you see for these notes</> : 'Kept in Lattice Aspect')}</p>
    </form>
  );
}

// ------------------------------------------------------------------------------------------------- the right side

function ChangeLines({ rows }: { rows: VaultChangeRow[] }) {
  return (
    <ol className="vc-changes" aria-label="The changes">
      {rows.map((r) => (
        <li key={r.id}>
          {r.direct ? (
            // a change made directly: Memory review's words, a mark for every agent the record names, never an author it does not credit
            <span className="vc-who vc-direct">{marksOf(r).map((w, i) => <Who key={i} who={w} compact />)}<span className="vc-who-name">{directWords(r.direct, runtimeName)}</span></span>
          ) : <Who who={r.who} />}
          <span className="vc-kind">{r.direct ? (r.direct.change === 'created' ? 'a new note' : r.direct.change === 'removed' ? 'removed' : 'changed') : r.kindRaw ? `changed (${r.kindRaw})` : CHANGE_KIND_LABEL[r.kind]}{r.section ? ` · ${r.section}` : ''}</span>
          <span className="vc-faint">{CHANGE_STATE_LABEL[r.state]}</span>
          <time dateTime={r.at} title={fmtDate(r.at)}>{relTime(r.at)}</time>
          {r.reason && !r.direct ? <q className="vc-reason" title={r.reason}>{r.reason}</q> : null}
        </li>
      ))}
    </ol>
  );
}

export interface DetailProps {
  git?: VaultGitState;
  selected?: Selection;
  view?: VaultChangesView;
  entries?: VaultHistoryEntry[];
  diff?: VaultDiff;
  diffError?: string;
  mode: DiffMode;
  expanded: number[];
  busy?: boolean;
  onMode: (m: DiffMode) => void;
  onExpand: (gap: number) => void;
  onOpen: (path: string) => void;
  onDiscard: (g: VaultNoteGroup) => void;
  onApply: (id: string) => void;
  onReject: (id: string) => void;
  onRebase: (id: string) => void;
  onEntryNote: (id: string, path: string) => void;
  onCommitAgain: (id: string) => void;
  onFinishIndex?: (id: string) => void;
  onDiscardApproved: (id: string, path: string) => void;
}

function Head({ path, title, chips, actions }: { path: string; title: string; chips?: ReactNode; actions?: ReactNode }) {
  const folder = path.split('/').slice(0, -1).join(' / ');
  return (
    <header className="vc-detail-head">
      <div className="vc-path"><span className="vc-folder">{folder ? `${folder} /` : ''}</span> <b>{title}</b>{chips}</div>
      <div className="vc-actions">{actions}</div>
    </header>
  );
}

function ModeToggle({ mode, onMode }: { mode: DiffMode; onMode: (m: DiffMode) => void }) {
  return (
    <span className="seg small" role="radiogroup" aria-label="How the diff is shown">
      <button type="button" aria-pressed={mode === 'unified'} onClick={() => onMode('unified')} title="Unified"><Rows3 size={13} aria-hidden /> Unified</button>
      <button type="button" aria-pressed={mode === 'split'} onClick={() => onMode('split')} title="Side by side"><Columns2 size={13} aria-hidden /> Side by side</button>
    </span>
  );
}

export function Detail(p: DetailProps) {
  const { selected, view, entries, diffError, mode, expanded, busy } = p;
  // a diff is drawn only under the note it is of (a late answer for another row is never shown here)
  const wanted = selected?.kind === 'note' ? selected.path : selected?.kind === 'proposal' ? view?.proposed.find((x) => x.id === selected.id)?.path : selected?.path;
  const diff = p.diff && (!wanted || p.diff.path.toLowerCase() === wanted.toLowerCase()) ? p.diff : undefined;
  const body = diffError ? <p className="vc-note err" role="alert">{diffError}</p> : diff ? <DiffView diff={diff} mode={mode} expanded={expanded} onExpand={p.onExpand} /> : <p className="vc-empty-line">Loading the diff…</p>;
  if (selected?.kind === 'note') {
    const g = view?.notes.find((n) => n.path === selected.path);
    if (!g) return <EmptyDetail text="This note has no changes waiting any more." />;
    return (
      <div className="vc-detail">
        <Head path={g.path} title={g.title} chips={<><span className="badge">{MARK[g.mark].label}</span>{g.untracked ? <span className="badge">not tracked by git</span> : g.headUnknown ? <span className="badge warn">last commit could not be read</span> : null}<Stats diff={diff} /></>} actions={<>
          <ModeToggle mode={mode} onMode={p.onMode} />
          <button type="button" className="btn sm ghost" onClick={() => p.onOpen(g.path)} disabled={!g.current.exists} title="Open the note in Memory"><ExternalLink size={13} aria-hidden /> Open note</button>
          <button type="button" className="btn sm" disabled={busy || !diff?.discard?.ok} onClick={() => p.onDiscard(g)} title={diff?.discard?.ok ? 'Put the note back as it was before these changes' : diff?.discard?.why ?? 'Checking whether the note can be put back…'}><Undo2 size={13} aria-hidden /> Discard changes</button>
        </>} />
        <div className="vc-since"><span>{g.source === 'git' ? (g.changes.length ? `Changed since the last commit · ${g.changes.length === 1 ? 'one change' : `${g.changes.length} changes`} the app recorded` : 'Changed since the last commit · no change the app recorded') : `${g.changes.length === 1 ? 'One change' : `${g.changes.length} changes`} since your last approval`}</span>{diff?.discard && !diff.discard.ok ? <span className="vc-faint" title={diff.discard.why}>Discard is not available: {diff.discard.why}</span> : null}</div>
        <ChangeLines rows={g.changes} />
        {body}
      </div>
    );
  }
  if (selected?.kind === 'proposal') {
    const r = view?.proposed.find((x) => x.id === selected.id);
    if (!r) return <EmptyDetail text="This proposal is not waiting any more." />;
    const stale = r.state === 'stale' || diff?.stale;
    return (
      <div className="vc-detail">
        <Head path={r.path} title={r.title} chips={<><span className={`badge${stale ? ' warn' : ''}`}>{stale ? 'the note changed under it' : CHANGE_STATE_LABEL[r.state]}</span><Stats diff={diff} /></>} actions={<>
          <ModeToggle mode={mode} onMode={p.onMode} />
          {stale ? <button type="button" className="btn sm" disabled={busy} onClick={() => p.onRebase(r.id)} title="Compare it with the note as it is now"><RefreshCw size={13} aria-hidden /> Re-base</button> : <button type="button" className="btn sm primary" disabled={busy} onClick={() => p.onApply(r.id)} title="Write it into the note; the version it replaces is kept"><Check size={13} aria-hidden /> Apply</button>}
          <button type="button" className="btn sm ghost" disabled={busy} onClick={() => p.onReject(r.id)}><X size={13} aria-hidden /> Reject</button>
        </>} />
        <div className="vc-since"><span>Not written yet: the note now, and the note as it would be</span></div>
        <ChangeLines rows={[r]} />
        {r.detail ? <p className="vc-note">{r.detail}</p> : null}
        {body}
      </div>
    );
  }
  if (selected?.kind === 'entry') {
    const e = entries?.find((x) => x.id === selected.id);
    if (!e) return <EmptyDetail text="Pick an entry from the list." />;
    const path = selected.path ?? e.notes[0]?.path;
    const note = e.notes.find((n) => n.path === path) ?? e.notes[0];
    return (
      <div className="vc-detail">
        <header className="vc-detail-head entry">
          <div className="vc-entry-title">
            <b>{e.summary}</b>
            {e.description ? <p className="vc-entry-desc">{e.description}</p> : null}
            <p className="vc-entry-meta"><time dateTime={e.at}>{fmtDate(e.at)}</time><span>{notesWord(e.notes.length)}</span>{e.agents.length ? <span>{e.agents.join(', ')}</span> : null}<CommitChip entry={e} /></p>
          </div>
          <div className="vc-actions"><ModeToggle mode={mode} onMode={p.onMode} /></div>
        </header>
        {e.commit?.state === 'failed' ? (
          <div className="vc-gitmsg" role="alert">
            <p>Not committed. Git said:</p>
            <pre>{e.commit.message}</pre>
            <button type="button" className="btn sm primary" disabled={busy || !p.git?.repo} onClick={() => p.onCommitAgain(e.id)}><GitCommitHorizontal size={13} aria-hidden /> Commit again</button>
          </div>
        ) : e.commit?.state === 'pending' ? (
          <div className="vc-gitmsg" role="status">
            <p>Approved, and the commit has not been made yet (it was waiting, or Lattice Aspect ended first).</p>
            <button type="button" className="btn sm primary" disabled={busy || !p.git?.repo} onClick={() => p.onCommitAgain(e.id)}><GitCommitHorizontal size={13} aria-hidden /> Commit</button>
          </div>
        ) : e.commit?.state === 'stale' ? (
          <div className="vc-gitmsg" role="alert">
            <p>Not committed: {e.commit.message}</p>
          </div>
        ) : e.commit?.state === 'committed' && e.commit.warning ? (
          <div className="vc-gitmsg" role="status">
            <p>{e.commit.warning}</p>
            {e.commit.indexPending?.length ? <button type="button" className="btn sm primary" disabled={busy || !p.git?.repo} onClick={() => p.onFinishIndex?.(e.id)} title="Set git's index for these notes to what the commit holds, now that nothing else holds it"><GitCommitHorizontal size={13} aria-hidden /> Finish</button> : null}
          </div>
        ) : null}
        {e.notes.length > 1 ? <div className="vc-entry-notes" role="tablist" aria-label="Notes in this entry">{e.notes.map((n) => <button key={n.path} type="button" role="tab" aria-selected={n.path === note?.path} className={n.path === note?.path ? 'sel' : ''} onClick={() => p.onEntryNote(e.id, n.path)}>{MARK[n.mark].icon}{n.title}</button>)}</div> : null}
        {note ? <Head path={note.path} title={note.title} chips={<Stats diff={diff} />} actions={<>
          <button type="button" className="btn sm ghost" onClick={() => p.onOpen(note.path)}><ExternalLink size={13} aria-hidden /> Open note</button>
          {e.kind === 'approval' && e.commit?.state !== 'stale' ? <button type="button" className="btn sm" disabled={busy} onClick={() => p.onDiscardApproved(e.id, note.path)} title="Put the note back as it was before these approved changes. That is a new change on top, listed under Changes; nothing committed is rewritten."><Undo2 size={13} aria-hidden /> Discard</button> : null}
        </>} /> : null}
        {body}
      </div>
    );
  }
  return <EmptyDetail text="Pick a note from the list to see what changed in it." />;
}

function EmptyDetail({ text }: { text: string }) {
  return <div className="vc-detail vc-detail-empty"><p>{text}</p></div>;
}

export function CommitChip({ entry }: { entry: Pick<VaultHistoryEntry, 'kind' | 'commit'> }) {
  if (entry.kind !== 'approval') return null;
  const c = entry.commit;
  if (!c || c.state === 'kept') return <span className="vc-faint" title="Your notes folder was not a git repository Lattice Aspect commits to when you approved this">kept in Lattice Aspect</span>;
  if (c.state === 'committed') return <><span className="vc-hash" title={c.hash}><GitCommitHorizontal size={12} aria-hidden />{c.hash.slice(0, 7)}</span>{c.indexPending?.length ? <span className="badge warn" title={c.warning}>index not set</span> : c.differs?.length ? <span className="badge warn" title={c.warning}>a hook changed it</span> : null}</>;
  if (c.state === 'none-needed') return <span className="vc-faint">no commit needed</span>;
  if (c.state === 'pending') return <span className="badge warn">not committed yet</span>;
  if (c.state === 'stale') return <span className="badge warn" title={c.message}>committed elsewhere</span>;
  return <span className="badge warn">not committed</span>;
}

// ------------------------------------------------------------------------------------------------- the whole panel, from props

export interface VaultChangesViewProps extends Omit<DetailProps, 'view' | 'entries'> {
  tab: Tab;
  view?: VaultChangesView;
  git?: VaultGitState;
  entries?: VaultHistoryEntry[];
  error?: string;
  notice?: string;
  filter: string;
  time: TimeFilter;
  checked: ReadonlySet<string>;
  summary: string;
  description: string;
  onTab: (t: Tab) => void;
  onFilter: (v: string) => void;
  onTime: (t: TimeFilter) => void;
  onSelect: (s: Selection) => void;
  onCheck: (path: string, on: boolean) => void;
  onCheckAll: (on: boolean) => void;
  onSummary: (v: string) => void;
  onDescription: (v: string) => void;
  onApprove: () => void;
  onPush: () => void;
  onKey?: (e: KeyboardEvent<HTMLDivElement>) => void;
  listRef?: React.Ref<HTMLDivElement>;
}

const within = (at: string, t: TimeFilter) => (t === 'any' ? true : Date.now() - Date.parse(at) <= (t === 'today' ? 24 : 24 * 7) * 3600_000);
const matchText = (f: string, ...parts: string[]) => !f || parts.join(' ').toLowerCase().includes(f.toLowerCase());

/** What the left list shows under the filters, in its order (the keyboard walks it). */
export function shownLists(view: VaultChangesView | undefined, filter: string, time: TimeFilter): { proposed: VaultChangeRow[]; notes: VaultNoteGroup[] } {
  if (!view) return { proposed: [], notes: [] };
  return {
    proposed: view.proposed.filter((r) => within(r.at, time) && matchText(filter, r.path, whoWords(r.who, runtimeName))),
    notes: view.notes.filter((n) => within(n.at, time) && matchText(filter, n.path, ...n.changes.map((c) => whoWords(c.who, runtimeName)))),
  };
}

export function VaultChangesView(p: VaultChangesViewProps) {
  const { tab, view, git, entries, error, notice, filter, time, checked, summary, description } = p;
  const { proposed, notes } = shownLists(view, filter, time);
  const ticked = notes.filter((n) => checked.has(n.path));
  const placeholder = defaultSummary(ticked);
  const waiting = (view?.counts.notes ?? 0) + (view?.counts.proposed ?? 0);
  return (
    <div className="vc-root">
      <aside className="vc-side">
        <div className="vc-tabs" role="tablist" aria-label="Note changes">
          <button type="button" role="tab" aria-selected={tab === 'changes'} className={tab === 'changes' ? 'on' : ''} onClick={() => p.onTab('changes')}>Changes {waiting ? <span className="vc-count">{waiting}</span> : null}</button>
          <button type="button" role="tab" aria-selected={tab === 'history'} className={tab === 'history' ? 'on' : ''} onClick={() => p.onTab('history')}><History size={13} aria-hidden /> History</button>
        </div>
        <GitLine git={git} busy={p.busy} onPush={p.onPush} />
        {view?.store?.unavailable || view?.store?.recovery ? <p className="vc-note warn"><TriangleAlert size={13} aria-hidden /> {view.store.unavailable ?? view.store.recovery}</p> : null}
        {tab === 'changes' && view?.gitProblem ? <p className="vc-note warn" role="alert"><TriangleAlert size={13} aria-hidden /> {view.gitProblem}</p> : null}
        <div className="vc-filter">
          <label className="vc-search"><Search size={13} aria-hidden /><input value={filter} placeholder={tab === 'changes' ? 'Filter by note or agent' : 'Filter the history'} onChange={(e) => p.onFilter(e.target.value)} aria-label="Filter" /></label>
          <select value={time} onChange={(e) => p.onTime(e.target.value as TimeFilter)} aria-label="When"><option value="any">Any time</option><option value="today">Last 24 hours</option><option value="week">Last 7 days</option></select>
        </div>
        <div className="vc-list" tabIndex={0} ref={p.listRef} onKeyDown={p.onKey} aria-label={tab === 'changes' ? 'Changed notes and proposals' : 'History'}>
          {tab === 'changes' ? (
            !view ? <p className="vc-empty-line">Reading the changes…</p>
              : !view.vault.available ? <EmptyList title="Your notes folder isn’t available here." text="Set your notes folder in Settings. Its changes are listed here once it can be read." />
                : !proposed.length && !notes.length ? (view.gitProblem && !view.notes.length ? <EmptyList title="Nothing is listed while git cannot be read." text="Git's answer is needed to tell which notes differ from the last commit; this list is not a clean state. Refresh to try again." /> : view.proposed.length || view.notes.length ? <EmptyList title="Nothing matches the filter." text="Clear the filter to see every change waiting for you." /> : <EmptyList title="No changes to review." text="When an agent changes a note, it shows here." />)
                  : <ChangesList view={view} proposed={proposed} notes={notes} selected={p.selected} checked={checked} onSelect={p.onSelect} onCheck={p.onCheck} onCheckAll={p.onCheckAll} />
          ) : (
            !entries ? <p className="vc-empty-line">Reading the history…</p>
              : !entries.length ? <EmptyList title="No approvals yet." text="Approve changes under Changes and each approval is listed here like a commit: your summary, when, which notes and whose changes, and the commit when your notes folder is a git repository." />
                : <HistoryList entries={entries.filter((e) => within(e.at, time) && matchText(filter, e.summary, e.description ?? '', ...e.notes.map((n) => n.path), ...e.agents))} selected={p.selected} onSelect={p.onSelect} />
          )}
        </div>
        {tab === 'changes' && view?.vault.available && notes.length ? <p className="vc-keys">↑ ↓ move · Space tick and next · Ctrl+Enter approve</p> : null}
        {tab === 'changes' && view?.vault.available ? <CommitBox count={ticked.length} listed={notes.filter((n) => !untickable(n)).length} summary={summary} placeholder={placeholder} description={description} git={git} busy={p.busy} onSummary={p.onSummary} onDescription={p.onDescription} onApprove={p.onApprove} /> : null}
        {error ? <p className="vc-note err" role="alert">{error}</p> : notice ? <p className="vc-note ok" role="status">{notice}</p> : null}
        {view?.unreadable ? <p className="vc-faint vc-unreadable">{view.unreadable} record{view.unreadable === 1 ? '' : 's'} in the queue could not be read as a change (no id or no note).</p> : null}
      </aside>
      <main className="vc-main">
        <Detail {...p} view={view} entries={entries} />
      </main>
    </div>
  );
}

function EmptyList({ title, text }: { title: string; text: string }) {
  return <div className="vc-empty"><b>{title}</b><p>{text}</p></div>;
}

export function HistoryList({ entries, selected, onSelect }: { entries: VaultHistoryEntry[]; selected?: Selection; onSelect: (s: Selection) => void }) {
  return (
    <section className="vc-group" aria-label="History">
      {entries.map((e) => {
        const sel = selected?.kind === 'entry' && selected.id === e.id;
        return (
          <button key={e.id} type="button" className={`vc-row entry k-${e.kind}${sel ? ' sel' : ''}`} onClick={() => onSelect({ kind: 'entry', id: e.id })} aria-current={sel ? 'true' : undefined}>
            <span className="vc-mark">{ENTRY_ICON[e.kind]}</span>
            <span className="vc-row-main"><b className="vc-title">{e.summary}</b><span className="vc-folder">{e.kind === 'approval' ? notesWord(e.notes.length) : e.notes[0]?.path ?? ''}{e.agents.length ? ` · ${e.agents.slice(0, 2).join(', ')}${e.agents.length > 2 ? '…' : ''}` : ''}</span></span>
            <span className="vc-row-meta"><CommitChip entry={e} /><time dateTime={e.at}>{relTime(e.at)}</time></span>
          </button>
        );
      })}
    </section>
  );
}

// ------------------------------------------------------------------------------------------------- the panel

/**
 * The ticks, by note: the hash of the note when it was ticked. A fresh list (nothing chosen since it loaded or since the
 * last approval) ticks every note that can be approved, as GitHub Desktop does. Once he has started choosing, a note that
 * arrives with a refresh, or changes after he ticked it, is not ticked for him.
 */
export function nextTicks(prev: ReadonlyMap<string, string | null>, notes: readonly VaultNoteGroup[], fresh: boolean): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const n of notes) {
    if (untickable(n)) continue;
    if (fresh) out.set(n.path, n.current.hash);
    else if (prev.has(n.path) && prev.get(n.path) === n.current.hash) out.set(n.path, n.current.hash);
  }
  return out;
}

const REFRESH_MS = 15_000;

export default function VaultChangesPanel({ panelId, params, setParams, visible }: PanelProps) {
  const tab: Tab = params.tab === 'history' ? 'history' : 'changes';
  const mode: DiffMode = params.view === 'split' ? 'split' : 'unified';
  const [view, setView] = useState<VaultChangesView>();
  const [git, setGit] = useState<VaultGitState>();
  const [entries, setEntries] = useState<VaultHistoryEntry[]>();
  const [selected, setSelected] = useState<Selection>();
  const [diff, setDiff] = useState<VaultDiff>();
  const [diffError, setDiffError] = useState<string>();
  const [expanded, setExpanded] = useState<number[]>([]);
  const [ticks, setTicks] = useState<Map<string, string | null>>(new Map());
  const [fresh, setFresh] = useState(true);
  const [summary, setSummary] = useState('');
  const [description, setDescription] = useState('');
  const [filter, setFilter] = useState('');
  const [time, setTime] = useState<TimeFilter>('any');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const listRef = useRef<HTMLDivElement>(null);
  // one gliding highlight over the rows (UI package 3); the selected row keeps its own look
  useGlide(listRef, { rows: '.vc-row', className: 'g-row' });
  const confirm = useApp((s) => s.confirm);

  const load = useCallback(() => {
    void vaultChangesApi.view().then((v) => setView(v), (e) => setError((e as Error).message));
    void vaultChangesApi.git().then(setGit, () => setGit(undefined));
    void vaultChangesApi.history().then((h) => setEntries(h.entries), () => undefined);
  }, []);
  useEffect(() => {
    if (!visible) return;
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [visible, load]);

  const { proposed, notes } = shownLists(view, filter, time);
  // a refresh keeps his choices: a note that arrives or changes after he started choosing is not ticked for him
  useEffect(() => { if (view) setTicks((prev) => nextTicks(prev, view.notes, fresh)); }, [view, fresh]);
  const checked = useMemo(() => new Set(notes.map((n) => n.path).filter((p) => ticks.has(p))), [notes, ticks]);
  const tick = (path: string, on: boolean) => { setFresh(false); setTicks((t) => { const next = new Map(t); const n = view?.notes.find((x) => x.path === path); if (on && n && !untickable(n)) next.set(path, n.current.hash); else next.delete(path); return next; }); };

  // the first row is selected when nothing is, or when the selected one is gone, as GitHub Desktop does
  useEffect(() => {
    if (tab === 'changes' && view) {
      const there = selected?.kind === 'note' ? notes.some((n) => n.path === selected.path) : selected?.kind === 'proposal' ? proposed.some((r) => r.id === selected.id) : false;
      if (!there) { const first = notes[0] ? { kind: 'note' as const, path: notes[0].path } : proposed[0] ? { kind: 'proposal' as const, id: proposed[0].id } : undefined; if (first || selected) setSelected(first); }
    }
    if (tab === 'history' && entries?.length && (selected?.kind !== 'entry' || !entries.some((e) => e.id === selected.id))) setSelected({ kind: 'entry', id: entries[0]!.id });
  }, [tab, view, entries, selected, notes, proposed]);

  // the selection's diff, read again whenever the view changes under it
  const stamp = selected?.kind === 'note' ? view?.notes.find((n) => n.path === selected.path)?.current.hash ?? '' : selected?.kind === 'proposal' ? view?.proposed.find((x) => x.id === selected.id)?.detail ?? '' : '';
  const selKey = selected ? JSON.stringify(selected) : '';
  const shownFor = useRef('');
  useEffect(() => {
    if (!selected) { setDiff(undefined); return; }
    let live = true;
    // another row: the last row's diff never stays under this one's heading while this one loads
    if (shownFor.current !== selKey) { setDiff(undefined); shownFor.current = selKey; }
    setDiffError(undefined);
    setExpanded([]);
    const read = selected.kind === 'note' ? vaultChangesApi.noteDiff(selected.path) : selected.kind === 'proposal' ? vaultChangesApi.changeDiff(selected.id) : vaultChangesApi.entryDiff(selected.id, selected.path);
    read.then((d) => { if (live) setDiff(d); }, (e) => { if (live) { setDiff(undefined); setDiffError((e as Error).message); } });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selKey, stamp]);

  const act = async (work: () => Promise<string | undefined>) => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try { const said = await work(); if (said) setNotice(said); } catch (e) { setError((e as Error).message); } finally { setBusy(false); load(); }
  };

  const approve = () => {
    const ticked = notes.filter((n) => checked.has(n.path));
    if (!ticked.length) return;
    const words = summary.trim() || defaultSummary(ticked);
    void act(async () => {
      const r = await vaultChangesApi.approve(ticked.map((n) => ({ path: n.path, hash: ticks.get(n.path) ?? n.current.hash, changes: n.changes.map((c) => c.id) })), words, description.trim() || undefined);
      setSummary('');
      setDescription('');
      setSelected(undefined);
      setFresh(true);
      const c = r.approval.commit;
      const tail = !c ? '' : c.state === 'committed' ? ` Committed ${c.hash.slice(0, 7)}.${c.warning ? ` ${c.warning}` : ''}` : c.state === 'none-needed' ? ' No commit was needed: the notes already match the last commit.' : c.state === 'pending' ? ' The commit has not been made yet; commit it from History.' : '';
      if (c?.state === 'failed') throw new Error(`Approved ${notesWord(ticked.length)}, but not committed. Git said: ${c.message}`);
      if (c?.state === 'stale') throw new Error(`Not committed: ${c.message}`);
      return `Approved ${notesWord(ticked.length)}.${tail}${r.warning ? ` ${r.warning}` : ''}`;
    });
  };

  const move = (step: number) => {
    const order: Selection[] = tab === 'changes' ? [...proposed.map((r) => ({ kind: 'proposal' as const, id: r.id })), ...notes.map((n) => ({ kind: 'note' as const, path: n.path }))] : (entries ?? []).map((e) => ({ kind: 'entry' as const, id: e.id }));
    if (!order.length) return;
    const at = order.findIndex((s) => JSON.stringify(s) === selKey);
    setSelected(order[Math.max(0, Math.min(order.length - 1, at < 0 ? 0 : at + step))]);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') return;
    if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); move(-1); }
    else if (e.key === ' ' && selected?.kind === 'note') { e.preventDefault(); tick(selected.path, !ticks.has(selected.path)); move(1); }
    else if (approveChord(e)) { e.preventDefault(); approve(); }
  };

  return (
    <div className="sw-fill vc-panel">
      <VaultChangesView
        tab={tab} view={view} git={git} entries={entries} error={error} notice={notice} filter={filter} time={time} checked={checked} summary={summary} description={description}
        selected={selected} diff={diff} diffError={diffError} mode={mode} expanded={expanded} busy={busy} listRef={listRef} onKey={onKey}
        onTab={(t) => { setParams({ tab: t }); setSelected(undefined); setFilter(''); }}
        onFilter={setFilter} onTime={setTime}
        onSelect={(s) => { setSelected(s); listRef.current?.focus({ preventScroll: true }); }}
        onCheck={tick}
        onCheckAll={(on) => { setFresh(false); setTicks(on ? new Map(notes.filter((n) => !untickable(n)).map((n) => [n.path, n.current.hash])) : new Map()); }}
        onSummary={(v) => { setFresh(false); setSummary(v); }} onDescription={(v) => { setFresh(false); setDescription(v); }} onApprove={approve}
        onPush={() => void (async () => {
          // say before pushing what goes: how many commits, and how many this panel did not make
          if (git?.pushForeign && !(await confirm(`Push ${git.ahead ?? 0} commit${git.ahead === 1 ? '' : 's'} to ${git.upstream}?`, pushWords(git), false))) return;
          // the tip he was shown goes with it: commits made since are refused by the server, not pushed unseen
          await act(async () => { const r = await vaultChangesApi.push(git?.head); if (!r.ok) throw new Error(r.message); return `Pushed. ${r.message}`.trim(); });
        })()}
        onMode={(m) => setParams({ view: m })}
        onExpand={(g) => setExpanded((x) => [...x, g])}
        onOpen={(path) => { dock.open('memory', { path }, { from: panelId }); }}
        onDiscard={(g) => void (async () => {
          if (!(await confirm(`Discard the changes to ${g.title}?`, `The note goes back to how it was before ${g.changes.length === 1 ? 'this change' : `these ${g.changes.length} changes`}. What it says now is kept in your notes’ history.`, true))) return;
          await act(async () => { const r = await vaultChangesApi.discard(g.path, g.current.hash, g.changes.map((c) => c.id)); setSelected(undefined); return `${r.discard.complete ? 'Put back' : 'Partly put back'}: ${g.title}.${r.discard.message ? ` ${r.discard.message}` : ''}${r.warning ? ` ${r.warning}` : ''}`; });
        })()}
        onApply={(id) => void act(async () => { await vaultChangesApi.apply(id); setSelected(undefined); return 'Applied. The version it replaced is kept.'; })}
        onReject={(id) => void act(async () => { await vaultChangesApi.reject(id); setSelected(undefined); return 'Rejected. Nothing was written.'; })}
        onRebase={(id) => void act(async () => { await vaultChangesApi.rebase(id); return 'Re-based onto the note as it is now. Look at it again before applying.'; })}
        onEntryNote={(id, path) => setSelected({ kind: 'entry', id, path })}
        onCommitAgain={(id) => void act(async () => { const r = await vaultChangesApi.commitAgain(id); const c = r.approval.commit; if (c?.state === 'failed') throw new Error(`Not committed. Git said: ${c.message}`); if (c?.state === 'stale') throw new Error(`Not committed: ${c.message}`); return c?.state === 'committed' ? `Committed ${c.hash.slice(0, 7)}.${c.warning ? ` ${c.warning}` : ''}` : 'No commit was needed.'; })}
        onFinishIndex={(id) => void act(async () => { const r = await vaultChangesApi.finishIndex(id); const c = r.approval.commit; const still = c?.state === 'committed' ? c.indexPending ?? [] : []; if (still.length) throw new Error(`Git's index is still held for ${still.join(', ')}; try again once the other program lets it go.`); return r.left.length ? `Finished. ${r.left.map((x) => `${x.path}: ${x.why}`).join(' ')}` : 'Finished: git\'s index holds what the commit holds.'; })}
        onDiscardApproved={(id, path) => void (async () => {
          if (!(await confirm('Discard these approved changes?', 'The note goes back to how it was before them. That is a new change on top, listed under Changes for you to approve; nothing committed is rewritten.', true))) return;
          await act(async () => { const r = await vaultChangesApi.discardApproved(id, path); return `Put back: ${r.discard.title}. It is listed under Changes.`; });
        })()}
      />
    </div>
  );
}
