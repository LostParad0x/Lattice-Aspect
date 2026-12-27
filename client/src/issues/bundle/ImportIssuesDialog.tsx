import { useEffect, useMemo, useState } from 'react';
import { Modal } from '../../components/ui';
import { ISSUE_STATUS_LABEL, type IssueProjectSummary } from '@shared/issues';
import { ISSUE_IMPORT_LIMITS, ISSUE_IMPORT_SUFFIX, type ImportFileOutcome, type ImportFilePreview, type ImportFileRow, type ImportFileRowStatus } from '@shared/issue-import';
import { ApiError } from '../../api';
import { issueFileImportApi, issuesApi } from '../api';
import { PRIORITY_LABEL, TYPE_LABEL } from '../view';
import './bundle.css';

/**
 * Import issues from a file (2026-11-20; server/issues/import-issues.ts, shared/issue-import.ts): a backlog compiled
 * outside the app, in an `*.aos-issues.json` file, put on the board in one step. The file is checked as soon as it is
 * chosen or dropped (a check changes nothing); each item shows as new, a likely duplicate, already imported or invalid;
 * The owner picks the items and the project, then Add creates only those, each once, as imported issues in the status
 * the item names. Nothing is verified, built or started; the only links made are the blocking links an item's blockedBy
 * names, and an import links only issues it files in the same pass (2026-11-21: shown on the item, and in the result).
 * Mount: <IssueFileImportDialog onClose={...} />.
 */
export interface IssueFileImportDialogProps {
  onClose: () => void;
  /** Told after an apply that added at least one issue (to refresh a list). */
  onApplied?: (outcome: ImportFileOutcome) => void;
}

const GROUPS: Array<{ status: ImportFileRowStatus; heading: string; label: string; tone: '' | 'ok' | 'warn' | 'danger' }> = [
  { status: 'new', heading: 'New', label: 'New', tone: 'ok' },
  { status: 'duplicate', heading: 'Likely duplicates', label: 'Likely duplicate', tone: 'warn' },
  { status: 'imported', heading: 'Already imported', label: 'Already imported', tone: '' },
  { status: 'invalid', heading: 'Invalid', label: 'Invalid', tone: 'danger' },
];
const GROUP = Object.fromEntries(GROUPS.map((g) => [g.status, g])) as Record<ImportFileRowStatus, (typeof GROUPS)[number]>;
/** Rows drawn per group at a time: a 300-item file stays quick to draw and to move through. */
export const IMPORT_PAGE = 40;
const selectable = (r: ImportFileRow) => !!r.ref && (r.status === 'new' || r.status === 'duplicate');
const HOW = { chosen: 'your choice', id: 'as the file says, by its id', name: 'as the file says, by its name' } as const;

export function IssueFileImportDialog({ onClose, onApplied }: IssueFileImportDialogProps) {
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [chosen, setChosen] = useState('');
  const [projects, setProjects] = useState<IssueProjectSummary[]>([]);
  const [preview, setPreview] = useState<ImportFilePreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [shown, setShown] = useState<Record<ImportFileRowStatus, number>>({ new: IMPORT_PAGE, duplicate: IMPORT_PAGE, imported: IMPORT_PAGE, invalid: IMPORT_PAGE });
  const [outcome, setOutcome] = useState<ImportFileOutcome | null>(null);
  const [error, setError] = useState<{ message: string; issues?: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);

  useEffect(() => { let on = true; issuesApi.projects().then((r) => on && setProjects(r.projects.filter((p) => p.registered && !p.archived)), () => undefined); return () => { on = false; }; }, []);

  const fail = (e: unknown) => setError({ message: (e as Error).message, ...(e instanceof ApiError && e.issues ? { issues: e.issues } : {}) });

  async function check(body: string, name: string | null, project: string, keep = false) {
    if (!body.trim()) return;
    setBusy(true); setError(null);
    try {
      const p = await issueFileImportApi.preview({ text: body, ...(project ? { projectId: project } : {}), ...(name ? { fileName: name } : {}) });
      setPreview(p);
      // the new items are selected to start with; a re-check keeps the choices still possible
      setSelected((s) => new Set(p.rows.filter((r) => selectable(r) && (keep ? s.has(r.ref!) : r.status === 'new')).map((r) => r.ref!)));
    } catch (e) { fail(e); setPreview(null); }
    finally { setBusy(false); }
  }

  async function readFile(file: File | undefined) {
    if (!file) return;
    if (file.size > ISSUE_IMPORT_LIMITS.fileBytes) { setError({ message: `${file.name} is larger than ${ISSUE_IMPORT_LIMITS.fileBytes / 1024 / 1024} MB; an issue import file is at most that. Nothing was read.` }); return; }
    const body = await file.text();
    setFileName(file.name); setText(body); setOutcome(null); setChosen('');
    await check(body, file.name, '');
  }

  async function apply(refs: readonly string[]) {
    if (!preview || !refs.length) return;
    setBusy(true); setError(null);
    try {
      const out = await issueFileImportApi.apply({ text, accept: refs, ...(chosen ? { projectId: chosen } : {}), ...(fileName ? { fileName } : {}) });
      setOutcome(out); setPreview(out.preview); setSelected(new Set());
      if (out.added.length) onApplied?.(out);
    } catch (e) { fail(e); }
    finally { setBusy(false); }
  }

  const rows = useMemo(() => preview?.rows ?? [], [preview]);
  const byGroup = useMemo(() => Object.fromEntries(GROUPS.map((g) => [g.status, rows.filter((r) => r.status === g.status)])) as Record<ImportFileRowStatus, ImportFileRow[]>, [rows]);
  const picked = rows.filter((r) => selectable(r) && selected.has(r.ref!)).map((r) => r.ref!);
  const toggle = (ref: string, on: boolean) => setSelected((s) => { const n = new Set(s); if (on) n.add(ref); else n.delete(ref); return n; });
  const footer = (
    <div className="ib-actions">
      <button className="btn ghost" onClick={onClose}>{outcome ? 'Close' : 'Cancel'}</button>
      {preview && byGroup.new.length ? <button className="btn ghost" onClick={() => setSelected((s) => new Set([...s, ...byGroup.new.map((r) => r.ref!)]))} disabled={busy}>Select all new ({byGroup.new.length})</button> : null}
      {preview && picked.length ? <button className="btn ghost" onClick={() => setSelected(new Set())} disabled={busy}>Select none</button> : null}
      {preview ? <button className="btn primary" onClick={() => void apply(picked)} disabled={busy || !preview.project || !picked.length}>{busy ? 'Working…' : `Add ${picked.length} issue${picked.length === 1 ? '' : 's'}`}</button>
        : <button className="btn primary" onClick={() => void check(text, fileName, chosen)} disabled={busy || !text.trim()}>{busy ? 'Checking…' : 'Check file'}</button>}
    </div>
  );

  return (
    <Modal title="Import issues from a file" onClose={onClose} footer={footer} size="wide">
      <div className="ib">
        <p className="ib-note">A list of new issues in a Lattice Aspect issue import file (<code>{`*${ISSUE_IMPORT_SUFFIX}`}</code>), written by an agent or by hand. Checking it changes nothing. You choose which items to add and to which project; each is added once, as an imported issue in the status the file gives it (Inbox, Backlog or Ready). Nothing is verified, built, linked to a task or started.</p>
        <section className="ib-section" aria-labelledby="iif-file-h">
          <h3 id="iif-file-h">File</h3>
          <div className={`ib-drop${over ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); void readFile(e.dataTransfer.files?.[0]); }}>
            <span>Drop the file here, or</span>
            <input type="file" accept=".json,application/json" aria-label="Choose an issue import file" onChange={(e) => void readFile(e.target.files?.[0])} disabled={busy} />
            {fileName ? <span className="ib-meta">{fileName}</span> : null}
          </div>
          <details className="ib-paste">
            <summary>Or paste the file’s JSON</summary>
            <textarea className="ib-code" value={text} onChange={(e) => { setText(e.target.value); setFileName(null); setPreview(null); setOutcome(null); }} aria-label="The issue import file's JSON" placeholder='{ "format": "agentic-os-issues-import", "version": 1, … }' spellCheck={false} />
            <div className="ib-actions"><button className="btn sm" onClick={() => void check(text, fileName, chosen, !!preview)} disabled={busy || !text.trim()}>Check</button></div>
          </details>
        </section>
        {error ? <div className="ib-callout danger" role="alert"><div>{error.message}</div>{error.issues?.length ? <ul className="ib-lines danger">{error.issues.map((i) => <li key={i}>{i}</li>)}</ul> : null}</div> : null}
        {outcome ? <ImportFileOutcomeView outcome={outcome} busy={busy} onRetry={(refs) => void apply(refs)} /> : null}
        {preview ? (
          <>
            <section className="ib-section" aria-labelledby="iif-where-h">
              <h3 id="iif-where-h">Where they go</h3>
              <div className="ib-actions">
                <label className="ib-field">
                  <span>Project</span>
                  <select value={chosen} onChange={(e) => { setChosen(e.target.value); void check(text, fileName, e.target.value, true); }} disabled={busy} aria-describedby="iif-project-said">
                    <option value="">As the file says{preview.fileProject.name || preview.fileProject.id ? ` (${preview.fileProject.name ?? preview.fileProject.id})` : ''}</option>
                    {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
                  </select>
                </label>
                <span id="iif-project-said" className="ib-meta">{preview.project ? `${preview.project.name}, ${HOW[preview.project.how]}` : 'No project yet: choose one'}</span>
              </div>
              {preview.project?.notes.length ? <ul className="ib-lines warn">{preview.project.notes.map((n) => <li key={n}>{n}</li>)}</ul> : null}
              {preview.projectProblems.length ? <ul className="ib-lines danger" aria-label="Why no project is chosen">{preview.projectProblems.map((n) => <li key={n}>{n}</li>)}</ul> : null}
              <p className="ib-provenance">Written by (as the file says): <b>{preview.author ?? 'not named in the file'}</b> · submitted by {preview.principal.label}. {preview.note ? <>The file’s note: “{preview.note}”</> : null}</p>
              {preview.ignored.length ? <p className="ib-meta">Ignored in the file’s head: {preview.ignored.join(', ')}</p> : null}
              <div className="ib-chips" aria-label="Items by state">
                {GROUPS.filter((g) => preview.counts[g.status]).map((g) => <span key={g.status} className={`ib-chip ${g.tone}`}>{preview.counts[g.status]} {g.heading.toLowerCase()}</span>)}
                <span className="ib-chip">{picked.length} selected</span>
              </div>
            </section>
            {GROUPS.filter((g) => byGroup[g.status].length).map((g) => {
              const list = byGroup[g.status], n = Math.min(shown[g.status], list.length);
              return (
                <section key={g.status} className="ib-section" aria-labelledby={`iif-${g.status}-h`}>
                  <h3 id={`iif-${g.status}-h`}>{g.heading} ({list.length})</h3>
                  <ul className="ib-list ib-results" aria-label={g.heading}>
                    {list.slice(0, n).map((r) => <ImportFileRowView key={`${r.index}`} row={r} selected={!!r.ref && selected.has(r.ref)} busy={busy} onToggle={(on) => r.ref && toggle(r.ref, on)} />)}
                  </ul>
                  {n < list.length ? <div className="ib-actions"><button className="btn sm" onClick={() => setShown((s) => ({ ...s, [g.status]: s[g.status] + IMPORT_PAGE }))}>Show {Math.min(IMPORT_PAGE, list.length - n)} more</button><span className="ib-meta">{n} of {list.length} shown</span></div> : null}
                </section>
              );
            })}
          </>
        ) : null}
      </div>
    </Modal>
  );
}

/** One item as the preview shows it (exported for its test). */
export function ImportFileRowView({ row, selected, busy, onToggle }: { row: ImportFileRow; selected: boolean; busy: boolean; onToggle: (on: boolean) => void }) {
  const g = GROUP[row.status];
  const name = row.ref ?? `item ${row.index + 1}`;
  const meta = [row.type ? TYPE_LABEL[row.type] : '', row.priority && row.priority !== 'none' ? PRIORITY_LABEL[row.priority] : '', row.issueStatus ? `to ${ISSUE_STATUS_LABEL[row.issueStatus]}` : '', row.labels?.length ? row.labels.join(', ') : ''].filter(Boolean).join(' · ');
  return (
    <li className="ib-row" aria-label={`${name}: ${row.title ?? 'no title'}, ${g.label}`}>
      <div className="ib-row-head">
        {selectable(row) ? <input type="checkbox" checked={selected} onChange={(e) => onToggle(e.target.checked)} disabled={busy} aria-label={`Add ${name}: ${row.title ?? ''}`} /> : null}
        <span className="ib-key">{name}</span>
        <span className="ib-title">{row.title ?? 'An item that could not be read'}</span>
        <span className={`ib-chip ${g.tone}`}>{g.label}</span>
        {meta ? <span className="ib-meta">{meta}</span> : null}
      </div>
      {row.existing ? <div className="ib-note">Already imported as <b>{row.existing.key}</b>{row.existing.edited ? ', edited since' : ''}{row.existing.archived ? ' (archived)' : ''}{row.existing.missing ? ' (its record is no longer there)' : ''}. Importing again adds nothing.</div> : null}
      {row.blockedBy?.length ? <div className="ib-meta">Blocked by {row.blockedBy.join(', ')}</div> : null}
      {row.problems.length ? <ul className="ib-lines danger" aria-label="Why it cannot be imported">{row.problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
      {row.warnings.length ? <ul className="ib-lines warn" aria-label="Worth knowing">{row.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : null}
      {row.ignored.length ? <div className="ib-meta">Ignored fields: {row.ignored.join(', ')}</div> : null}
      {row.description || row.source ? (
        <details className="ib-more">
          <summary>Details</summary>
          {row.description ? <p className="ib-note">{row.description}</p> : null}
          {row.source ? <p className="ib-meta">Source: {row.source}</p> : null}
        </details>
      ) : null}
    </li>
  );
}

/** What an apply did (exported for its test): what was added with its keys, what was skipped and why, a retry for failures. */
export function ImportFileOutcomeView({ outcome, busy, onRetry }: { outcome: ImportFileOutcome; busy: boolean; onRetry: (refs: string[]) => void }) {
  const keys = outcome.added.map((a) => `${a.key}${a.resumed ? ' (finished)' : ''}`);
  return (
    <section className="ib-section" aria-live="polite" aria-labelledby="iif-out-h">
      <h3 id="iif-out-h">Result</h3>
      {outcome.added.length ? <div className="ib-callout ok">Added {outcome.added.length} issue{outcome.added.length === 1 ? '' : 's'} to {outcome.projectName}: {keys.slice(0, 40).join(', ')}{keys.length > 40 ? ` and ${keys.length - 40} more` : ''}.</div> : <div className="ib-callout">Nothing was added.</div>}
      {outcome.failed.length ? (
        <div className="ib-callout danger">
          <div>{outcome.failed.length} could not be added:</div>
          <ul className="ib-lines danger">{outcome.failed.map((f) => <li key={f.ref}>{f.ref}: {f.reason}</li>)}</ul>
          <div className="ib-actions"><button className="btn sm" onClick={() => onRetry(outcome.failed.map((f) => f.ref))} disabled={busy}>Try {outcome.failed.length === 1 ? 'it' : `these ${outcome.failed.length}`} again</button><span className="ib-meta">nothing is added twice</span></div>
        </div>
      ) : null}
      {outcome.skipped.length ? <><div className="ib-meta">Skipped {outcome.skipped.length}:</div><ul className="ib-lines">{outcome.skipped.map((s, n) => <li key={`${s.ref}-${n}`}>{s.ref}{s.key ? ` (${s.key})` : ''}: {s.reason}</li>)}</ul></> : null}
      {outcome.links ? <div className="ib-meta">Blocking links: {outcome.links.made} made{outcome.links.notMade.length ? `, ${outcome.links.notMade.length} not made:` : '.'}</div> : null}
      {outcome.links?.notMade.length ? <ul className="ib-lines warn">{outcome.links.notMade.map((l, n) => <li key={`${l.ref}-${l.blockedBy}-${n}`}>{l.key || l.ref} blocked by {l.blockedBy}: {l.reason}</li>)}</ul> : null}
      {outcome.notSelected ? <p className="ib-meta">{outcome.notSelected} item{outcome.notSelected === 1 ? ' was' : 's were'} not selected and left out.</p> : null}
    </section>
  );
}
