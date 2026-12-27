import { useMemo, useState } from 'react';
import { Modal } from '../../components/ui';
import { BUNDLE_LIMITS, OUTCOME_LABEL, type ImportOutcome, type ImportPreview, type ImportPreviewRow, type ImportRowStatus } from '@shared/issue-bundle';
import { ApiError } from '../../api';
import { issueBundleApi } from '../api';
import './bundle.css';

/**
 * Import an agent's result file (package F, 2026-11-19; docs/issues/notes/F.md): check it, see every change each result
 * would make with who submits it and who it says wrote it, accept or reject each result, reconcile a stale one against the
 * latest record (a fresh preview), then apply only the accepted, valid ones. Nothing is applied before Apply; an imported
 * fix is an imported report, never a verification. Mount: <IssueResultsImportDialog projectId={...} onClose={...} />.
 */
export interface IssueResultsImportDialogProps {
  projectId: string;
  onClose: () => void;
  /** Told after an apply that changed at least one issue (to refresh a list). */
  onApplied?: (outcome: ImportOutcome) => void;
}

const STATUS: Record<ImportRowStatus, { label: string; tone: '' | 'ok' | 'warn' | 'danger' }> = {
  ready: { label: 'Ready', tone: 'ok' }, stale: { label: 'Changed since export', tone: 'warn' }, applied: { label: 'Already imported', tone: '' }, blocked: { label: 'Blocked', tone: 'warn' }, invalid: { label: 'Invalid', tone: 'danger' },
};

export function IssueResultsImportDialog({ projectId, onClose, onApplied }: IssueResultsImportDialogProps) {
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [reconcile, setReconcile] = useState<string[]>([]);
  const [accept, setAccept] = useState<Record<string, boolean>>({});
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const [error, setError] = useState<{ message: string; issues?: string[] } | null>(null);
  const [busy, setBusy] = useState(false);

  async function readFile(file: File | undefined) {
    if (!file) return;
    if (file.size > BUNDLE_LIMITS.resultBytes) { setError({ message: `${file.name} is larger than ${BUNDLE_LIMITS.resultBytes / 1024 / 1024} MB; a result file is at most that. Nothing was read.` }); return; }
    setFileName(file.name); setText(await file.text()); setPreview(null); setOutcome(null); setError(null); setAccept({}); setReconcile([]);
  }

  async function check(nextReconcile = reconcile) {
    setBusy(true); setError(null);
    try {
      const p = await issueBundleApi.previewImport(projectId, text, nextReconcile);
      setPreview(p); setReconcile(nextReconcile);
      // a decision stays only while its row can still be applied
      setAccept((a) => Object.fromEntries(Object.entries(a).filter(([id]) => p.rows.some((r) => r.resultId === id && r.status === 'ready'))));
    } catch (e) { setError({ message: (e as Error).message, ...(e instanceof ApiError && e.issues ? { issues: e.issues } : {}) }); setPreview(null); }
    finally { setBusy(false); }
  }

  async function apply() {
    if (!preview) return;
    const decisions = preview.rows.filter((r) => r.resultId && accept[r.resultId] !== undefined).map((r) => ({ resultId: r.resultId!, accept: accept[r.resultId!]!, ...(accept[r.resultId!] && r.against !== undefined && (r.reconciled || r.resume) ? { against: r.against } : {}) }));
    if (!decisions.length) return;
    setBusy(true); setError(null);
    try {
      const out = await issueBundleApi.applyImport(projectId, text, decisions);
      setOutcome(out); setPreview(out.preview); setAccept({}); setReconcile([]);
      if (out.applied.length) onApplied?.(out);
    } catch (e) { setError({ message: (e as Error).message, ...(e instanceof ApiError && e.issues ? { issues: e.issues } : {}) }); }
    finally { setBusy(false); }
  }

  const ready = useMemo(() => preview?.rows.filter((r) => r.status === 'ready' && r.resultId) ?? [], [preview]);
  const accepted = ready.filter((r) => accept[r.resultId!]).length;
  const footer = (
    <div className="ib-actions">
      <button className="btn ghost" onClick={onClose}>{outcome ? 'Close' : 'Cancel'}</button>
      {preview && ready.length ? <button className="btn ghost" onClick={() => setAccept(Object.fromEntries(ready.map((r) => [r.resultId!, true])))} disabled={busy}>Accept all ready</button> : null}
      {preview ? <button className="btn primary" onClick={apply} disabled={busy || !accepted}>{busy ? 'Applying…' : `Apply ${accepted} accepted`}</button>
        : <button className="btn primary" onClick={() => check([])} disabled={busy || !text.trim()}>{busy ? 'Checking…' : 'Check result file'}</button>}
    </div>
  );

  return (
    <Modal title="Import results" onClose={onClose} footer={footer} size="wide">
      <div className="ib">
        <p className="ib-note">A result file an agent wrote for a bundle you exported. You see each change before anything happens; only the results you accept are applied, through the same rules as everything else. An imported fix is stored as an imported report: it can move an issue to Testing, never verify, build, install or close it.</p>
        <section className="ib-section" aria-labelledby="ib-file-h">
          <h3 id="ib-file-h">Result file</h3>
          <div className="ib-actions">
            <input type="file" accept=".json,application/json" aria-label="Choose a result file" onChange={(e) => void readFile(e.target.files?.[0])} />
            {fileName ? <span className="ib-meta">{fileName}</span> : null}
          </div>
          <textarea className="ib-code" value={text} onChange={(e) => { setText(e.target.value); setFileName(null); setPreview(null); setOutcome(null); }} aria-label="Or paste the result file's JSON" placeholder='Or paste it here: { "format": "agentic-os.issue-results", … }' spellCheck={false} />
          {preview ? <div className="ib-actions"><button className="btn sm" onClick={() => check(reconcile)} disabled={busy}>Check again</button></div> : null}
        </section>
        {error ? <div className="ib-callout danger" role="alert"><div>{error.message}</div>{error.issues?.length ? <ul className="ib-lines danger">{error.issues.map((i) => <li key={i}>{i}</li>)}</ul> : null}</div> : null}
        {outcome ? <ImportOutcomeView outcome={outcome} /> : null}
        {preview ? (
          <>
            <section className="ib-section" aria-labelledby="ib-prov-h">
              <h3 id="ib-prov-h">Bundle {preview.bundleId} · {preview.projectName}</h3>
              <p className="ib-provenance">{preview.provenance}</p>
              <div className="ib-chips" aria-label="Results by state">
                {(Object.keys(STATUS) as ImportRowStatus[]).filter((s) => preview.counts[s]).map((s) => <span key={s} className={`ib-chip ${STATUS[s].tone}`}>{preview.counts[s]} {STATUS[s].label.toLowerCase()}</span>)}
              </div>
              {preview.untouched.length ? <p className="ib-note">Not mentioned, left untouched: {preview.untouched.map((u) => u.key).join(', ')}.</p> : null}
            </section>
            <ul className="ib-list ib-results" aria-label="Results">
              {preview.rows.map((r) => <ResultRow key={`${r.index}`} row={r} accept={r.resultId ? accept[r.resultId] : undefined} busy={busy}
                onDecide={(v) => r.resultId && setAccept((a) => ({ ...a, [r.resultId!]: v }))}
                onReconcile={() => r.resultId && void check([...new Set([...reconcile, r.resultId])])} />)}
            </ul>
          </>
        ) : null}
      </div>
    </Modal>
  );
}

/** One result as the preview shows it (exported for its test). */
export function ResultRow({ row, accept, busy, onDecide, onReconcile }: { row: ImportPreviewRow; accept: boolean | undefined; busy: boolean; onDecide: (v: boolean) => void; onReconcile: () => void }) {
  const s = STATUS[row.status];
  const name = row.resultId ?? `result ${row.index + 1}`;
  return (
    <li className="ib-row" aria-label={`${row.key ?? row.issueId ?? 'Unknown issue'}: ${name}, ${s.label}`}>
      <div className="ib-row-head">
        {row.key ? <span className="ib-key">{row.key}</span> : null}
        <span className="ib-title">{row.title ?? row.issueId ?? 'An issue that could not be read'}</span>
        <span className={`ib-chip ${s.tone}`}>{s.label}</span>
        {row.outcome ? <span className="ib-meta">{OUTCOME_LABEL[row.outcome]}</span> : null}
        <span className="ib-meta">{name}{row.reconciled ? ' · reconciled' : ''}{row.resume ? ' · finishing an interrupted import' : ''}</span>
        {row.status === 'ready' && row.resultId ? (
          <span className="ib-decide" role="radiogroup" aria-label={`Decide ${name}`}>
            <label><input type="radio" name={`ib-${row.index}`} checked={accept === true} onChange={() => onDecide(true)} disabled={busy} />Accept</label>
            <label><input type="radio" name={`ib-${row.index}`} checked={accept === false} onChange={() => onDecide(false)} disabled={busy} />Reject</label>
          </span>
        ) : null}
      </div>
      {row.summary ? <div className="ib-note">{row.summary}</div> : null}
      {row.problems.length ? <ul className="ib-lines danger" aria-label="Why it cannot be applied">{row.problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
      {row.changedSince?.length ? (
        <div className="ib-callout warn">
          <div>Changed since the export:</div>
          <ul className="ib-lines warn">{row.changedSince.map((c) => <li key={c}>{c}</li>)}</ul>
          {row.status === 'stale' ? <div className="ib-actions"><button className="btn sm" onClick={onReconcile} disabled={busy}>Compare with the latest version</button><span className="ib-meta">a new preview, without applying anything</span></div> : null}
        </div>
      ) : null}
      {row.warnings.length ? <ul className="ib-lines warn" aria-label="Worth knowing">{row.warnings.map((w) => <li key={w}>{w}</li>)}</ul> : null}
      {row.changes.length ? <ul className="ib-lines ok" aria-label="What applying it changes">{row.changes.map((c) => <li key={c}>{c}</li>)}</ul> : null}
    </li>
  );
}

/** What an apply did (exported for its test). */
export function ImportOutcomeView({ outcome }: { outcome: ImportOutcome }) {
  return (
    <section className="ib-section" aria-live="polite" aria-labelledby="ib-out-h">
      <h3 id="ib-out-h">Outcome</h3>
      {outcome.applied.length ? <div className="ib-callout ok">Applied {outcome.applied.map((a) => `${a.key}${a.resumed ? ' (finished)' : ''}`).join(', ')}, stored as imported.</div> : <div className="ib-callout">Nothing was applied.</div>}
      {outcome.failed.length ? <ul className="ib-lines danger">{outcome.failed.map((f) => <li key={f.resultId}>{f.key ? `${f.key}: ` : ''}{f.reason}</li>)}</ul> : null}
      {outcome.skipped.length ? <ul className="ib-lines">{outcome.skipped.map((f, n) => <li key={`${f.resultId}-${n}`}>{f.key ? `${f.key}: ` : ''}{f.reason}</li>)}</ul> : null}
    </section>
  );
}
