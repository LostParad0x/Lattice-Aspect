import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { ArrowUpRight, Check, GitCompareArrows, Lock, Minus, X } from 'lucide-react';
import type { IntegrationFileDiff, ManifestEntry } from '@shared/teams';
import { adopt, teamsApi } from '../teams/teams-api';
import { reducedMotion } from '../ui/motion';
import { dock } from '../workspaces/dock';
import { applyWords, footCount, footSentence, hunkLines, hunkOn, initialPicks, KIND_WORD, lineCounts, projectFile, tickOf, tickedCount, toggleFile, toggleHunk, transcriptLines, type ChangeRow, type ChangeSet, type GutterLine, type Picks, type Tick } from './changes-work';
import { integrateTicked } from './work-apply';
import './work-view.css';

/**
 * The work view's main pane (2026-12-01, slice 4 of the agent-work experience; adapted from Beautiful UI's harness main pane,
 * its DiffTable and its CodeBlock, MIT, Copyright (c) 2026 Shane Levine, THIRD_PARTY_NOTICES.md): a header with the title,
 * the count of files and a close mark; a card "Proposed changes" with one row per changed file (its name with its folder
 * quiet beside it, the kind of change, +A −D from the record, and a tick where the change can be selected) that opens to its
 * diff with per-hunk ticks where the integration supports hunks; and the foot, the plain count of what is ticked and
 * "Integrate N changes". Every row, word and figure is the record's (changes-work.ts). The one action is the Changes
 * inspector's own integration step for exactly the ticked selection (work-apply.ts); ticking sends nothing. Opening a row
 * reads its diff from the worktree (GET, nothing changes). The look is work-view.css on the theme's names.
 */

/** The tick: a box that fills in the row's tone when on, a bar when only some hunks are taken, empty when off. */
function TickBox({ tick }: { tick: Tick }) {
  return <span className={`wv-box t-${tick}`} aria-hidden>{tick === 'on' ? <Check size={11} strokeWidth={3} /> : tick === 'mixed' ? <Minus size={11} strokeWidth={3} /> : null}</span>;
}

/** A count whose digits roll up or down when it changes (their Apply count). */
function RollCount({ n }: { n: number }) {
  const prev = useRef(n), dir = useRef<'up' | 'down'>('up');
  if (prev.current !== n) { dir.current = n > prev.current ? 'up' : 'down'; prev.current = n; }
  return <span className="wv-roll-box"><span key={n} className="wv-roll" data-dir={dir.current}>{n}</span></span>;
}

/** Diff lines in one gutter with a hairline (their CodeBlock): removed lines tinted danger with a hatched bar, added ok. */
function Lines({ lines }: { lines: GutterLine[] }) {
  return (
    <div className="wv-code">
      {lines.map((l, i) => l.t === 'more'
        ? <div key={i} className="wv-ln t-more"><span className="wv-gut" aria-hidden /><span className="wv-ln-text">⋯ {l.s}</span></div>
        : <div key={i} className={`wv-ln t-${l.t}`}><span className="wv-gut">{l.n ?? ''}</span><span className="wv-ln-sign" aria-label={l.t === 'add' ? 'added' : l.t === 'del' ? 'removed' : undefined}>{l.t === 'add' ? '+' : l.t === 'del' ? '−' : ' '}</span><code className="wv-ln-text">{l.s || ' '}</code></div>)}
    </div>
  );
}

/** A row's open body: the integration's hunks (each with its tick where hunks can be chosen) or the transcript's lines. */
function RowDiff({ set, row, diff, error, pick, busy, onHunk, file }: { set: ChangeSet; row: ChangeRow; diff?: IntegrationFileDiff; error?: string; pick: Picks[string] | undefined; busy: boolean; onHunk: (id: string, all: string[]) => void; file?: { root: string; path: string } }) {
  if (!set.team) {
    const lines = transcriptLines(row.lines ?? [], !!row.cut);
    return (
      <div className="wv-diff">
        {lines.length ? <Lines lines={lines} /> : <p className="wv-note">The record holds no lines for this change.</p>}
        {file ? <button type="button" className="btn ghost sm wv-open" onClick={() => dock.open('editor', file)}><ArrowUpRight size={12} aria-hidden /> Open in the Editor</button> : null}
      </div>
    );
  }
  if (row.locked) return <div className="wv-diff"><p className="wv-note"><Lock size={11} aria-hidden /> Never integrated: {row.locked}. Its content is not shown.</p></div>;
  if (error) return <div className="wv-diff"><p className="wv-note err" role="alert">{error}</p></div>;
  if (!diff) return <div className="wv-diff"><p className="wv-note" role="status">Reading the change from the worktree…</p></div>;
  const all = diff.hunks.map((h) => h.id);
  const choose = set.mode === 'integrate' && row.hunkable && diff.selectable && all.length > 1;
  return (
    <div className="wv-diff">
      {diff.note ? <p className="wv-note">{diff.note}</p> : null}
      {choose ? <p className="wv-note">Only the ticked hunks go into the project; the rest stay in the worktree.</p> : null}
      {diff.hunks.map((h) => {
        const on = hunkOn(pick, h.id);
        return (
          <div key={h.id} className={`wv-hunk${choose && !on ? ' is-off' : ''}`}>
            <div className="wv-hunk-head">
              <code>{h.header}</code>
              {choose ? <button type="button" role="checkbox" aria-checked={on} className="wv-tick wv-hunk-tick" disabled={busy} aria-label={`Include this hunk of ${row.path}: ${h.header}`} title={on ? 'Ticked: this hunk goes into the project' : 'Left in the worktree'} onClick={() => onHunk(h.id, all)}><TickBox tick={on ? 'on' : 'off'} /></button> : null}
            </div>
            <Lines lines={hunkLines(h)} />
          </div>
        );
      })}
      {diff.truncated ? <p className="wv-note">The rest of this file's changes are not shown.</p> : null}
    </div>
  );
}

export interface WorkPaneProps {
  set: ChangeSet;
  /** The manifest's entries, for the ticks (an integration's set). */
  entries?: readonly ManifestEntry[];
  /** Other tasks of the conversation's agents with changes, to choose between. */
  tasks?: Array<{ id: string; label: string }>;
  onTask?: (taskId: string) => void;
  /** The row last asked for (a file chip) and a count that grows each time. */
  file?: string; goto: number;
  /** Project folders by id and the conversation's folder, for opening an applied file in the Editor. */
  roots?: ReadonlyMap<string, string>; cwd?: string;
  onClose: () => void;
}

export function WorkPane({ set, entries, tasks, onTask, file, goto, roots, cwd, onClose }: WorkPaneProps) {
  const team = set.team;
  // the ticks start from the manifest's decisions and are kept here until Integrate: ticking sends nothing
  const decisions = useMemo(() => (entries ?? []).map((e) => `${e.path}:${e.decision}:${(e.hunks ?? []).join(',')}`).join('|'), [entries]);
  const [picks, setPicks] = useState<Picks>(() => initialPicks(entries ?? []));
  const seen = useRef(`${team?.manifestId}|${decisions}`);
  useEffect(() => { const k = `${team?.manifestId}|${decisions}`; if (seen.current !== k) { seen.current = k; setPicks(initialPicks(entries ?? [])); } }, [team?.manifestId, decisions, entries]);
  const [open, setOpen] = useState<string | undefined>();
  const [diffs, setDiffs] = useState<Record<string, { diff?: IntegrationFileDiff; error?: string }>>({});
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [asked, setAsked] = useState<number>();
  const body = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const deciding = set.mode === 'integrate';
  const ticked = tickedCount(set.rows, picks);

  // a row's diff is read from the worktree when it first opens (the inspector's own read; nothing changes)
  const after = (path: string) => entries?.find((e) => e.path === path)?.after ?? '';
  useEffect(() => {
    if (!team || !open) return undefined;
    const key = `${team.manifestId}:${open}:${after(open)}`;
    if (diffs[key]) return undefined;
    let live = true;
    teamsApi.integrationDiff(team.teamId, team.taskId, open).then((r) => { if (live) setDiffs((d) => ({ ...d, [key]: { diff: r.diff } })); }).catch((e) => { if (live) setDiffs((d) => ({ ...d, [key]: { error: (e as Error).message } })); });
    return () => { live = false; };
  }, [team?.teamId, team?.taskId, team?.manifestId, open]); // eslint-disable-line react-hooks/exhaustive-deps

  // a file asked for (a chip under the turn) opens and is brought into view in this pane's own scroller alone
  useLayoutEffect(() => {
    if (!goto || !file) return;
    const row = set.rows.find((r) => r.key === file || r.path === file);
    if (!row) return;
    setOpen(row.path);
    const el = body.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(row.key)}"]`);
    if (el && body.current) body.current.scrollTo({ top: Math.max(0, el.offsetTop - 8), behavior: reducedMotion() ? 'auto' : 'smooth' });
  }, [goto]); // eslint-disable-line react-hooks/exhaustive-deps

  const integrate = async () => {
    if (!team || !entries || busy || !ticked) return;
    setBusy(true); setError('');
    try {
      const snap = await integrateTicked(teamsApi.integrate, { teamId: team.teamId, taskId: team.taskId, manifestId: team.manifestId, entries, picks });
      adopt(snap); setAsked(ticked);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const inspector = () => (team ? dock.open('integration', { teamId: team.teamId, taskId: team.taskId }) : set.sessionId ? dock.open('managed-changes', { sessionId: set.sessionId }) : undefined);
  const toggle = (row: ChangeRow) => { if (deciding && row.selectable && !busy) setPicks((p) => toggleFile(p, row.path)); };
  const headKey = (row: ChangeRow) => (e: KeyboardEvent<HTMLButtonElement>) => {
    // Space ticks the row; Enter opens it (the button's own click)
    if (e.key === ' ' && deciding && row.selectable) { e.preventDefault(); if (!e.repeat) toggle(row); }
  };
  const n = set.rows.length;

  return (
    <section className={`wv-pane m-${set.mode}`} aria-labelledby={titleId}>
      <header className="wv-head">
        <span className="wv-title" id={titleId}>Changes</span>
        <span className="fr-count" aria-label={`${n} file${n === 1 ? '' : 's'}`}>{n}</span>
        {tasks && tasks.length > 1 && team ? (
          <select className="wv-task" aria-label="Task" value={team.taskId} onChange={(e) => onTask?.(e.target.value)}>
            {tasks.map((t) => <option key={t.id} value={t.id}>{t.label.slice(0, 70)}</option>)}
          </select>
        ) : team ? <span className="wv-sub" title={team.taskLabel}>{team.taskLabel}{set.who ? ` · ${set.who}` : ''}</span> : set.who ? <span className="wv-sub">{set.who}</span> : null}
        <span className="wv-head-keys">
          {team || set.sessionId ? <button type="button" className="sw-icon-btn wv-key" aria-label={team ? 'Open in the Changes inspector' : 'Open the agent\'s change records'} title={team ? 'Open in the Changes inspector (its file list, tests, review and history)' : 'Open the agent\'s change records'} onClick={inspector}><GitCompareArrows size={14} aria-hidden /></button> : null}
          <button type="button" className="sw-icon-btn wv-key" aria-label="Close the changes" title="Close the changes and return to the plain thread (they stay closed for this conversation until you open them again)" onClick={onClose}><X size={14} aria-hidden /></button>
        </span>
      </header>
      <div className="wv-body" ref={body}>
        <div className="wv-card">
          <div className="wv-card-bar">
            <span className="wv-card-title">{set.title}</span>
            {deciding ? <span className="wv-hint">Tick rows to include them · open one for its diff</span> : <span className="wv-hint">Open a row for its diff</span>}
          </div>
          <div className="wv-cols" aria-hidden><span>File</span><span>Change</span><span>Lines</span>{deciding ? <span className="wv-col-tick">Include</span> : <span />}</div>
          <ul className="wv-rows" role="list">
            {set.rows.map((row, i) => {
              const pick = picks[row.path];
              const key = team ? `${team.manifestId}:${row.path}:${after(row.path)}` : '';
              const d = team ? diffs[key] : undefined;
              const tick = tickOf(pick, d?.diff?.selectable ? d.diff.hunks.length : undefined);
              const isOpen = open === row.path;
              const on = deciding ? tick !== 'off' : true;
              const fileRef = !team && set.mode === 'applied' && roots ? projectFile(row.path, cwd, roots) : undefined;
              const bodyId = `${titleId}-r${i}`;
              const counts = lineCounts(row.adds, row.dels);
              return (
                <li key={row.key} data-row={row.key} className={`wv-row k-${row.kind}${on ? ' is-on' : ''}${isOpen ? ' is-open' : ''}${row.locked ? ' is-locked' : ''}`} style={{ '--wv-i': Math.min(i, 8) } as CSSProperties}>
                  <div className="wv-row-line">
                    <button type="button" className="wv-row-head" aria-expanded={isOpen} aria-controls={bodyId} onKeyDown={headKey(row)} onKeyUp={(e) => { if (e.key === ' ' && deciding && row.selectable) e.preventDefault(); }} onClick={() => setOpen(isOpen ? undefined : row.path)}
                      title={`${row.path}${row.from ? ` (from ${row.from})` : ''}\n${KIND_WORD[row.kind]}${row.form ? ` · ${row.form}` : counts.text ? ` · ${counts.text}${row.edits && row.edits > 1 ? ` across ${row.edits} edits` : ''}` : ''}\n${isOpen ? 'Hide' : 'Show'} its diff${deciding && row.selectable ? ' · Space ticks it' : ''}`}>
                      <span className="wv-file"><span className="wv-name">{row.name}</span>{row.dir ? <span className="wv-dir">{row.dir}</span> : null}{row.from ? <span className="wv-dir">← {row.from}</span> : null}</span>
                      <span className={`wv-kind k-${row.kind}`}><i className="wv-kind-dot" aria-hidden />{KIND_WORD[row.kind]}</span>
                      {row.form ? <span className="wv-lines">{row.form}</span> : (
                        <span className="wv-lines">{counts.add !== undefined ? <span className="wv-add" aria-hidden>+{counts.add}</span> : null}{counts.del !== undefined ? <span className="wv-del" aria-hidden>−{counts.del}</span> : null}{counts.words ? <span className="sr-only">{counts.words}</span> : null}</span>
                      )}
                    </button>
                    {deciding && row.selectable ? (
                      <button type="button" role="checkbox" aria-checked={tick === 'mixed' ? 'mixed' : tick === 'on'} className="wv-tick" disabled={busy} aria-label={`Include ${row.path}`} title={tick === 'on' ? 'Ticked: goes into the project when you integrate' : tick === 'mixed' ? 'Some of its hunks are ticked' : 'Not ticked: stays in the worktree'} onClick={() => toggle(row)}><TickBox tick={tick} /></button>
                    ) : row.locked ? <span className="wv-tick-slot" title={row.locked}><Lock size={12} aria-label="Never integrated" /></span>
                      : fileRef ? <button type="button" className="sw-icon-btn wv-tick-slot wv-open-file" aria-label={`Open ${row.name} in the Editor`} title="Open it in the Editor" onClick={() => dock.open('editor', fileRef)}><ArrowUpRight size={13} aria-hidden /></button>
                        : <span className="wv-tick-slot" />}
                  </div>
                  <div className="wv-row-body" id={bodyId} inert={!isOpen}>
                    <div className="wv-clip">{isOpen ? <RowDiff set={set} row={row} diff={d?.diff} error={d?.error} pick={pick} busy={busy} file={fileRef} onHunk={(id, all) => setPicks((p) => toggleHunk(p, row.path, id, all))} /> : null}</div>
                  </div>
                </li>
              );
            })}
          </ul>
          {!n ? <p className="wv-note wv-empty">No files are listed in this record.</p> : null}
        </div>
      </div>
      <footer className="wv-foot">
        {deciding ? <>
          <span className="wv-foot-count" aria-live="polite">{footCount(set.rows, picks)}</span>
          {error ? <span className="wv-foot-line err" role="alert">{error}</span> : asked !== undefined && team ? <span className="wv-foot-line" role="status">Asked to integrate {asked} change{asked === 1 ? '' : 's'}: {footSentence(set).toLowerCase()}</span> : null}
          <button type="button" className="btn primary wv-apply" disabled={busy || !ticked} aria-label={busy ? 'Integrating' : applyWords(ticked)} title={ticked ? `Approve and integrate the ${ticked} ticked change${ticked === 1 ? '' : 's'}: each is checked against the content you see here, merged three ways with the project, and nothing else is touched` : 'Tick at least one change first'} onClick={() => void integrate()}>
            {/* one text run inside the button: the button lays its children out as flex items with a gap, which put space
                on both sides of the rolling digit when the words were separate items */}
            {busy ? 'Integrating…' : <span className="wv-apply-words">Integrate <RollCount n={ticked} /> change{ticked === 1 ? '' : 's'}</span>}
          </button>
        </> : <>
          <span className="wv-foot-line" role="status">{footSentence(set)}</span>
          {set.mode === 'conflict' ? <button type="button" className="btn primary wv-apply" onClick={inspector}>Resolve in the Changes inspector</button> : null}
        </>}
      </footer>
    </section>
  );
}
