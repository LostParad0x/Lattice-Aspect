import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal } from '../../components/ui';
import { formatBytes } from '@shared/attachments';
import type { EvidenceRecord, IssueListItem } from '@shared/issues';
import { BUNDLE_LIMITS, type BundleSelection, type BundleSizeSummary } from '@shared/issue-bundle';
import { issueBundleApi, issuesApi } from '../api';
import './bundle.css';

/**
 * Export issues as an Agentic OS bundle (package F, 2026-11-19; docs/issues/notes/F.md): the owner picks issues and, for
 * each, the evidence to include (none is ticked by default: a bundle never carries a whole project or a conversation by
 * default), sees what the bundle would hold and its size, and downloads one zip an agent can work from without MCP.
 * Exporting changes no issue. Mount: <IssueBundleExportDialog projectId={...} issueIds={[...]} onClose={...} />.
 */
export interface IssueBundleExportDialogProps {
  projectId: string;
  /** Issues ticked when the dialog opens (the ones the owner had selected in the panel). */
  issueIds?: readonly string[];
  onClose: () => void;
  /** Told when the zip was handed to the browser to save. */
  onExported?: (out: { bundleId: string; fileName: string }) => void;
}

type Evidence = EvidenceRecord & { available: boolean };

export function IssueBundleExportDialog({ projectId, issueIds = [], onClose, onExported }: IssueBundleExportDialogProps) {
  const [issues, setIssues] = useState<IssueListItem[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(issueIds));
  const [evidence, setEvidence] = useState<Record<string, Evidence[]>>({});
  const [chosen, setChosen] = useState<Record<string, Set<string>>>({});
  const [instructions, setInstructions] = useState('');
  const [summary, setSummary] = useState<BundleSizeSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ bundleId: string; fileName: string } | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    let live = true;
    issuesApi.list({ projectId, limit: 200, sort: 'number' }).then((p) => { if (live) setIssues(p.items); }).catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [projectId]);

  // each ticked issue's evidence, read once (only to offer it: nothing is ticked for the owner)
  useEffect(() => {
    for (const id of picked) {
      if (evidence[id]) continue;
      issuesApi.evidence(projectId, id).then((r) => setEvidence((m) => ({ ...m, [id]: r.evidence.filter((x) => !x.removed) }))).catch(() => setEvidence((m) => ({ ...m, [id]: [] })));
    }
  }, [picked, projectId, evidence]);

  const selection: BundleSelection | null = useMemo(() => {
    if (!picked.size) return null;
    return { issues: [...picked].map((issueId) => ({ issueId, evidenceIds: [...(chosen[issueId] ?? [])] })), ...(instructions.trim() ? { instructions: instructions.trim() } : {}) };
  }, [picked, chosen, instructions]);

  // what the bundle would hold, asked again shortly after each change (writes nothing)
  useEffect(() => {
    if (!selection) { setSummary(null); return; }
    const n = ++seq.current;
    const t = window.setTimeout(() => {
      issueBundleApi.summary(projectId, selection).then((s) => { if (n === seq.current) { setSummary(s); setError(null); } }).catch((e: Error) => { if (n === seq.current) setError(e.message); });
    }, 250);
    return () => window.clearTimeout(t);
  }, [projectId, selection]);

  const toggleIssue = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else if (n.size < BUNDLE_LIMITS.issues) n.add(id); return n; });
  const toggleEvidence = (issueId: string, id: string) => setChosen((m) => { const n = new Set(m[issueId] ?? []); if (n.has(id)) n.delete(id); else n.add(id); return { ...m, [issueId]: n }; });

  async function exportNow() {
    if (!selection) return;
    setBusy(true); setError(null);
    try {
      const out = await issueBundleApi.export(projectId, selection);
      const url = URL.createObjectURL(out.blob);
      const a = document.createElement('a');
      a.href = url; a.download = out.fileName; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      setDone({ bundleId: out.bundleId, fileName: out.fileName });
      onExported?.({ bundleId: out.bundleId, fileName: out.fileName });
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  const blocking = summary?.problems.filter((p) => !/no longer kept/.test(p)) ?? [];
  const footer = (
    <div className="ib-actions">
      <button className="btn ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>
      <button className="btn primary" onClick={exportNow} disabled={!selection || busy || blocking.length > 0} aria-describedby="ib-export-size">{busy ? 'Exporting…' : 'Export bundle'}</button>
    </div>
  );

  return (
    <Modal title="Export issues as a bundle" onClose={onClose} footer={footer} size="wide">
      <div className="ib">
        <p className="ib-note">One zip with a task brief, the issues' ids, keys and revisions, their acceptance criteria, the evidence you tick, a result schema, an example and a validator. An agent can work from it without Lattice Aspect and return a result file to import. Exporting changes no issue.</p>
        <section className="ib-section" aria-labelledby="ib-issues-h">
          <h3 id="ib-issues-h">Issues ({picked.size} of at most {BUNDLE_LIMITS.issues})</h3>
          {!issues ? <p className="ib-note">Loading issues…</p> : !issues.length ? <p className="ib-note">This project has no issues.</p> : (
            <ul className="ib-list">
              {issues.map((i) => (
                <li key={i.id} className="ib-row">
                  <div className="ib-row-head">
                    <label>
                      <input type="checkbox" checked={picked.has(i.id)} onChange={() => toggleIssue(i.id)} aria-label={`Include ${i.key} ${i.title}`} />
                      <span className="ib-key">{i.key}</span>
                      <span className="ib-title">{i.title}</span>
                    </label>
                    <span className="ib-meta">{i.status} · revision {i.revision}{i.evidence ? ` · ${i.evidence} evidence` : ''}</span>
                  </div>
                  {picked.has(i.id) && (evidence[i.id]?.length ? (
                    <ul className="ib-evidence" aria-label={`Evidence of ${i.key} to include`}>
                      {evidence[i.id]!.map((e) => (
                        <li key={e.id}>
                          <label>
                            <input type="checkbox" checked={!!chosen[i.id]?.has(e.id)} onChange={() => toggleEvidence(i.id, e.id)} />
                            <span>{e.name}</span>
                            <span className="ib-meta">{e.kind.replace('-', ' ')} · {formatBytes(e.blob?.bytes ?? (e.text?.length ?? 0))}</span>
                            {!e.available ? <span className="ib-missing">bytes no longer kept</span> : null}
                          </label>
                        </li>
                      ))}
                    </ul>
                  ) : evidence[i.id] ? <p className="ib-note ib-evidence">No evidence on this issue.</p> : null)}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="ib-section" aria-labelledby="ib-words-h">
          <h3 id="ib-words-h">Words for the agent (optional)</h3>
          <textarea value={instructions} maxLength={BUNDLE_LIMITS.instructions} onChange={(e) => setInstructions(e.target.value)} aria-labelledby="ib-words-h" placeholder="Shown at the top of the brief." />
        </section>
        <section className="ib-section" aria-labelledby="ib-size-h" aria-live="polite">
          <h3 id="ib-size-h">What the bundle holds</h3>
          {summary ? (
            <div id="ib-export-size" className="ib-summary">
              <span><b>{summary.issues}</b> issue{summary.issues === 1 ? '' : 's'}</span>
              <span><b>{summary.evidence}</b> of at most {summary.limits.evidence} pieces of evidence</span>
              <span>about <b>{formatBytes(summary.estimatedBytes)}</b> of at most {formatBytes(summary.limits.bundleBytes)}</span>
            </div>
          ) : <p id="ib-export-size" className="ib-note">Tick at least one issue.</p>}
          {summary?.problems.length ? <ul className={`ib-lines ${blocking.length ? 'danger' : 'warn'}`}>{summary.problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
        </section>
        {error ? <div className="ib-callout danger" role="alert">{error}</div> : null}
        {done ? <div className="ib-callout ok" role="status">Downloaded {done.fileName} (bundle {done.bundleId}). Give it to the agent, then import its result file here when it comes back.</div> : null}
      </div>
    </Modal>
  );
}
