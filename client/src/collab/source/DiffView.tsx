import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Columns2, FileText, Rows3 } from 'lucide-react';
import type { SourceFile } from '@shared/collab/source';
import { anchorKey, anchorOf, lineLabel, splitRows, type DiffLine, type FileDiff } from './diff';
import { Composer, Thread, type ThreadView } from './Threads';
import { CHANGE_LETTER, DIFF_KEYS, fileWords } from './words';
import type { People } from './parts';

/**
 * One revision's changes (package P2): the file list, then each file's hunks unified or side by side, with line comment
 * threads under their lines. Built for the keyboard: the diff is one tab stop whose lines are moved through with the arrow
 * keys (or J and K), N and P move between files, ] and [ between changes, C or Enter comments on the line; every line is
 * read out with its number, what happened to it and its text.
 */

export type DiffMode = 'unified' | 'split';
type Anchor = { path: string; line: number; side: 'old' | 'new' };
type Row =
  | { kind: 'line'; file: number; line: DiffLine }
  | { kind: 'split'; file: number; left: DiffLine | null; right: DiffLine | null };

export interface DiffViewProps {
  files: SourceFile[];
  diffs: FileDiff[];
  rev: number;
  threads: ThreadView[];
  people: People;
  mode: DiffMode;
  canDiscuss: boolean;
  busy: boolean;
  /** The diff is still arriving, or only part of it is read: files not read yet are said so. */
  partial: boolean;
  onMode: (m: DiffMode) => void;
  onComment: (anchor: Anchor, body: string) => Promise<boolean>;
  onReply: (threadId: string, body: string) => Promise<boolean>;
  onResolve: (threadId: string, resolved: boolean) => void;
}

const isChange = (r: Row) => r.kind === 'line' ? r.line.kind !== 'ctx' : (r.left?.kind ?? 'ctx') !== 'ctx' || (r.right?.kind ?? 'ctx') !== 'ctx';
const rowLabel = (r: Row): string => {
  if (r.kind === 'line') return lineLabel(r.line);
  if (r.left && r.right && r.left === r.right) return lineLabel(r.left);
  return [r.left ? lineLabel(r.left) : 'no old line', r.right ? lineLabel(r.right) : 'no new line'].join('; ');
};
/** The anchor a comment from a row takes; in side by side, the side the person moved to (the new side by default). */
const rowAnchor = (path: string, r: Row, side: 'old' | 'new'): { anchor: Anchor; line: DiffLine } | null => {
  if (r.kind === 'line') return { anchor: anchorOf(path, r.line), line: r.line };
  const l = side === 'old' ? r.left ?? r.right : r.right ?? r.left;
  return l ? { anchor: anchorOf(path, l, l === r.left && l !== r.right ? 'old' : side), line: l } : null;
};

export function DiffView({ files, diffs, rev, threads, people, mode, canDiscuss, busy, partial, onMode, onComment, onReply, onResolve }: DiffViewProps) {
  const region = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState(0);
  const [side, setSide] = useState<'old' | 'new'>('new');
  const [composing, setComposing] = useState<{ row: number; anchor: Anchor; text: string } | null>(null);
  const [current, setCurrent] = useState<string | null>(null);

  // every focusable row of every file, in order, and where each file's rows start
  const { rows, starts, hunkStarts } = useMemo(() => {
    const rows: Row[] = [], starts: number[] = [], hunkStarts = new Map<number, string>();
    diffs.forEach((f, i) => {
      starts.push(rows.length);
      for (const h of f.hunks) {
        hunkStarts.set(rows.length, h.header);
        if (mode === 'split') for (const s of splitRows(h)) rows.push({ kind: 'split', file: i, left: s.left, right: s.right });
        else for (const l of h.lines) rows.push({ kind: 'line', file: i, line: l });
      }
    });
    return { rows, starts, hunkStarts };
  }, [diffs, mode]);
  useEffect(() => { setCursor((c) => Math.min(c, Math.max(0, rows.length - 1))); }, [rows.length]);

  const shown = useMemo(() => threads.filter((t) => t.rev === rev), [threads, rev]);
  const byAnchor = useMemo(() => {
    const m = new Map<string, ThreadView[]>();
    for (const t of shown) { const k = anchorKey(t.anchor); m.set(k, [...(m.get(k) ?? []), t]); }
    return m;
  }, [shown]);
  const placed = useMemo(() => {
    const s = new Set<string>();
    for (const r of rows) {
      const path = diffs[r.file]!.path;
      for (const l of r.kind === 'line' ? [r.line] : [r.left, r.right]) if (l) { if (l.old !== null) s.add(anchorKey({ path, line: l.old, side: 'old' })); if (l.new !== null) s.add(anchorKey({ path, line: l.new, side: 'new' })); }
    }
    return s;
  }, [rows, diffs]);

  const focusRow = (i: number) => {
    const n = Math.max(0, Math.min(rows.length - 1, i));
    setCursor(n);
    requestAnimationFrame(() => region.current?.querySelector<HTMLElement>(`[data-row="${n}"]`)?.focus());
  };
  const startComment = (i: number) => {
    const r = rows[i];
    if (!r || !canDiscuss) return;
    const a = rowAnchor(diffs[r.file]!.path, r, side);
    if (a) setComposing({ row: i, anchor: a.anchor, text: a.line.text });
  };
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (t.closest('textarea, input, button, select, summary, a, .src-thread')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    const fileOf = rows[cursor]?.file ?? 0;
    let handled = true;
    if (k === 'ArrowDown' || k === 'j') focusRow(cursor + 1);
    else if (k === 'ArrowUp' || k === 'k') focusRow(cursor - 1);
    else if (k === 'Home') focusRow(0);
    else if (k === 'End') focusRow(rows.length - 1);
    else if (k === 'n' || k === 'N') focusRow(starts[Math.min(starts.length - 1, fileOf + 1)] ?? cursor);
    else if (k === 'p' || k === 'P') focusRow(starts[fileOf] === cursor ? starts[Math.max(0, fileOf - 1)] ?? 0 : starts[fileOf] ?? 0);
    else if (k === ']') { let i = cursor + 1; while (i < rows.length && (!isChange(rows[i]!) || isChange(rows[i - 1]!))) i++; if (i < rows.length) focusRow(i); }
    else if (k === '[') { let i = cursor - 1; while (i > 0 && (!isChange(rows[i]!) || isChange(rows[i - 1]!))) i--; if (i >= 0 && isChange(rows[i]!)) focusRow(i); }
    else if (k === 'ArrowLeft' && mode === 'split') setSide('old');
    else if (k === 'ArrowRight' && mode === 'split') setSide('new');
    else if (k === 'c' || k === 'Enter') startComment(cursor);
    else if (k === 'v') onMode(mode === 'split' ? 'unified' : 'split');
    else handled = false;
    if (handled) e.preventDefault();
  };

  const threadsAt = (path: string, ls: Array<DiffLine | null>): ThreadView[] => {
    const out: ThreadView[] = [];
    for (const l of ls) {
      if (!l) continue;
      if (l.new !== null) out.push(...(byAnchor.get(anchorKey({ path, line: l.new, side: 'new' })) ?? []));
      if (l.old !== null && l.kind === 'del') out.push(...(byAnchor.get(anchorKey({ path, line: l.old, side: 'old' })) ?? []));
      // an unchanged line is one line on both sides: a thread on its old number is shown with it too
      if (l.old !== null && l.kind === 'ctx') out.push(...(byAnchor.get(anchorKey({ path, line: l.old, side: 'old' })) ?? []));
    }
    return [...new Set(out)];
  };
  const threadRow = (key: string, list: ThreadView[], lineText: string | undefined): ReactNode => list.length ? <div key={key} role="row" className="src-trow"><div role="cell">{list.map((t) => <Thread key={t.threadId} thread={t} people={people} {...(lineText !== undefined ? { lineText } : {})} canDiscuss={canDiscuss} busy={busy} onReply={onReply} onResolve={onResolve} />)}</div></div> : null;
  const composerRow = (i: number): ReactNode => composing && composing.row === i ? <div key={`c${i}`} role="row" className="src-trow"><div role="cell">
    <Composer label={`Comment on ${composing.anchor.side} line ${composing.anchor.line} of ${composing.anchor.path}`} busy={busy} submitLabel="Comment"
      {...(composing.anchor.side === 'new' ? { suggestFrom: composing.text } : {})}
      onSubmit={async (text) => { const ok = await onComment(composing.anchor, text); if (ok) { setComposing(null); focusRow(i); } return ok; }}
      onCancel={() => { setComposing(null); focusRow(i); }} />
  </div></div> : null;

  const num = (n: number | null) => <span className="src-ln" aria-hidden>{n ?? ''}</span>;
  const sign = (l: DiffLine | null) => l?.kind === 'add' ? '+' : l?.kind === 'del' ? '−' : ' ';
  const fileByPath = new Map(files.map((f) => [f.path, f]));
  const missing = files.filter((f) => !diffs.some((d) => d.path === f.path));

  return <div className="src-diffwrap">
    <div className="src-difftools">
      <div className="seg" role="radiogroup" aria-label="How the changes are shown">
        <button type="button" role="radio" aria-checked={mode === 'unified'} onClick={() => onMode('unified')}><Rows3 size={12} aria-hidden /> Unified</button>
        <button type="button" role="radio" aria-checked={mode === 'split'} onClick={() => onMode('split')}><Columns2 size={12} aria-hidden /> Side by side</button>
      </div>
      <details className="src-keys"><summary>Keys</summary><dl>{DIFF_KEYS.map(([k, w]) => <Fragment key={k}><dt><kbd>{k}</kbd></dt><dd>{w}</dd></Fragment>)}</dl></details>
    </div>
    <div className="src-review">
      <nav className="src-files" aria-label="Changed files">
        <ul>
          {files.map((f) => {
            const i = diffs.findIndex((d) => d.path === f.path), d = diffs[i];
            return <li key={f.path}>
              <button type="button" className={current === f.path ? 'sel' : ''} aria-current={current === f.path ? 'true' : undefined} disabled={i < 0} title={`${f.path}: ${fileWords(f)}`}
                onClick={() => { setCurrent(f.path); if (i >= 0) focusRow(starts[i] ?? 0); }}>
                <span className={`src-letter c-${f.change}`} aria-label={fileWords(f)}>{CHANGE_LETTER[f.change]}</span>
                <span className="src-fpath">{f.path.split('/').pop()}<span className="src-fdir">{f.path.includes('/') ? ` ${f.path.slice(0, f.path.lastIndexOf('/'))}` : ''}</span></span>
                {d ? <span className="src-fcount">{d.binary ? 'binary' : !d.hunks.length ? (f.change === 'mode' ? 'mode' : 'no lines') : <><span className="src-add">+{d.adds}</span> <span className="src-del">−{d.dels}</span></>}</span> : <span className="src-fcount faint">{partial ? 'not read yet' : 'no text change'}</span>}
              </button>
            </li>;
          })}
        </ul>
      </nav>
      <div ref={region} className={`src-diff m-${mode}`} role="region" aria-label={`Changes in revision ${rev}`} onKeyDown={keys}>
        {!diffs.length ? <p className="shp-quiet">{partial ? 'Reading the changes…' : 'No text changes in this revision.'}</p> : null}
        {diffs.map((f, fi) => {
          const meta = fileByPath.get(f.path);
          const other = threads.filter((t) => t.anchor.path === f.path && (t.rev !== rev || !placed.has(anchorKey(t.anchor))));
          return <article key={f.path} className="src-dfile" aria-label={f.path}>
            <header className="src-dfile-head">
              <FileText size={12} aria-hidden />
              <code className="src-dpath">{f.from ? <><span className="faint">{f.from}</span> → </> : null}{f.path}</code>
              <span className="faint">{meta ? fileWords(meta) : f.notes.join(', ')}</span>
              <span className="grow" />
              {f.binary ? <span className="faint">binary file: not shown</span> : f.hunks.length ? <span><span className="src-add">+{f.adds}</span> <span className="src-del">−{f.dels}</span></span> : null}
            </header>
            {f.binary ? <p className="faint src-dnote">A binary file changed. Its content travels with the proposal and is checked byte for byte. It is not shown here.</p> : null}
            {!f.binary && !f.hunks.length ? <p className="faint src-dnote">{meta?.change === 'mode' ? 'Only its mode changed.' : meta?.change === 'rename' ? 'Renamed without a change to its content.' : 'No lines changed.'}</p> : null}
            {f.hunks.length ? <div role="table" aria-label={`Lines of ${f.path}`} className="src-lines">
              {rows.map((r, i) => {
                if (r.file !== fi) return null;
                const head = hunkStarts.get(i);
                const focus = i === cursor;
                const parts: ReactNode[] = [];
                if (head) parts.push(<div key={`h${i}`} role="row" className="src-hunk"><span role="cell">{head}</span></div>);
                if (r.kind === 'line') {
                  parts.push(<div key={i} role="row" data-row={i} tabIndex={focus ? 0 : -1} aria-label={rowLabel(r)} className={`src-l l-${r.line.kind}${focus ? ' cur' : ''}`} onFocus={() => setCursor(i)} onClick={() => setCursor(i)} onDoubleClick={() => startComment(i)}>
                    {num(r.line.old)}{num(r.line.new)}<span className="src-sign" aria-hidden>{sign(r.line)}</span><span className="src-code" aria-hidden>{r.line.text || ' '}</span>
                  </div>);
                  parts.push(threadRow(`t${i}`, threadsAt(f.path, [r.line]), r.line.text));
                } else {
                  const same = r.left === r.right;
                  parts.push(<div key={i} role="row" data-row={i} tabIndex={focus ? 0 : -1} aria-label={rowLabel(r) + (focus && !same ? `. Commenting on the ${side} side` : '')} className={`src-s${focus ? ' cur' : ''}`} onFocus={() => setCursor(i)} onClick={() => setCursor(i)}>
                    <span className={`src-half l-${r.left?.kind ?? 'none'}${focus && side === 'old' && !same ? ' side' : ''}`} aria-hidden onClick={() => setSide('old')} onDoubleClick={() => { setSide('old'); startComment(i); }}>{num(r.left?.old ?? null)}<span className="src-sign">{r.left ? sign(r.left) : ''}</span><span className="src-code">{r.left ? r.left.text || ' ' : ''}</span></span>
                    <span className={`src-half l-${r.right?.kind ?? 'none'}${focus && side === 'new' && !same ? ' side' : ''}`} aria-hidden onClick={() => setSide('new')} onDoubleClick={() => { setSide('new'); startComment(i); }}>{num(r.right?.new ?? null)}<span className="src-sign">{r.right ? sign(r.right) : ''}</span><span className="src-code">{r.right ? r.right.text || ' ' : ''}</span></span>
                  </div>);
                  parts.push(threadRow(`t${i}`, threadsAt(f.path, same ? [r.left] : [r.left, r.right]), r.right?.text));
                }
                parts.push(composerRow(i));
                return <Fragment key={`f${i}`}>{parts}</Fragment>;
              })}
            </div> : null}
            {other.length ? <details className="src-other" open={other.some((t) => t.rev === rev && !t.resolved)}>
              <summary>{other.length} comment thread{other.length === 1 ? '' : 's'} on lines not shown here or on other revisions</summary>
              {other.map((t) => <Thread key={t.threadId} thread={t} people={people} canDiscuss={canDiscuss} busy={busy} {...(t.rev !== rev ? { otherRev: t.rev } : {})} onReply={onReply} onResolve={onResolve} />)}
            </details> : null}
          </article>;
        })}
        {missing.length && !partial ? <p className="faint src-dnote">{missing.length} file{missing.length === 1 ? '' : 's'} changed with no text to show (a mode change, or a rename with no change in content).</p> : null}
      </div>
    </div>
  </div>;
}
