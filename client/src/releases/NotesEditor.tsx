import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Copy, Download, Eye, FileText, Lock, PencilLine, RefreshCw } from 'lucide-react';
import { applyNotesEdit, draftChecks, NOTES_CERTAINTY_LABEL, notesBody, renderNotes, type NotesDoc, type NotesEdit, type NotesItem, type NotesLabel } from '@shared/release-notes';
import { ApiError } from '../api';
import { issueNotesApi, issuesApi, notesUrl, versionPreviewUrl, type NotesRevisionInfo, type ReleaseDraftView } from '../issues/api';
import { useApp } from '../store';
import { readDraft, useRead } from './data';
import { notesActionLabel, revisionWords } from './view';

/**
 * Release notes (2026-11-20, package B2) on package F's draft model (shared/release-notes.ts, server/issues/notes.ts):
 * the draft comes from what the release's builds actually hold (refreshed, keeping saved decisions); only confirmed items
 * are in by default, candidate, uncertain and manually asserted ones are listed, marked and left out until the owner
 * includes them; a missing release note is flagged with a way to the issue's own text. The preview is the shared
 * rendering of exactly what would be saved, and finalizing first shows the exact text it freezes. Copy and Download take
 * one notes revision exactly, labelled Draft or Finalized. Nothing here publishes anywhere.
 */

type Edits = Record<string, { included?: boolean; text?: string | null }>;

/** The edit the person has made on top of the draft the service gave (only what differs). */
export function editOf(doc: NotesDoc, edits: Edits, intro: string | undefined): NotesEdit {
  const items = Object.entries(edits).flatMap(([issueId, e]) => {
    const cur = doc.items.find((i) => i.issueId === issueId);
    if (!cur) return [];
    const out: NotesEdit['items'][number] = { issueId };
    if (e.included !== undefined && e.included !== cur.included) out.included = e.included;
    if (e.text !== undefined && (e.text ?? '') !== (cur.text ?? '')) out.text = e.text;
    return out.included !== undefined || out.text !== undefined ? [out] : [];
  });
  return { ...(intro !== undefined && intro !== doc.intro ? { intro } : {}), items };
}
export const isDirty = (e: NotesEdit) => e.intro !== undefined || e.items.length > 0;

/** The notes items with their inclusion, certainty and missing-note marks (pure, for tests). */
export function NotesItemsView({ doc, frozen, onToggle, onReword, onIssue }: { doc: NotesDoc; frozen: boolean; onToggle?: (i: NotesItem, on: boolean) => void; onReword?: (i: NotesItem, text: string | null) => void; onIssue?: (issueId: string) => void }) {
  const [editing, setEditing] = useState<string>();
  if (!doc.items.length) return <p className="faint">The selected builds hold no issue. The notes will say no user-facing changes are listed.</p>;
  return (
    <ul className="rl-list rl-notes-items" aria-label="Notes items">
      {doc.items.map((i) => {
        const shown = i.text || i.note || i.title;
        return (
          <li key={i.issueId} className={`rl-nitem${i.included ? ' on' : ''} c-${i.certainty}`}>
            <div className="rl-nitem-head">
              {frozen ? <span className={`is-flag${i.included ? '' : ' f-stale'}`}>{i.included ? 'Listed' : 'Not listed'}</span> : (
                <label className="is-check rl-include"><input type="checkbox" checked={i.included} onChange={(e) => onToggle?.(i, e.target.checked)} aria-label={`Include ${i.key} in the notes`} /> {i.included ? 'Included' : 'Left out'}</label>
              )}
              {onIssue ? <button className="is-link rl-key" onClick={() => onIssue(i.issueId)} title="Open the issue">{i.key}</button> : <span className="rl-key">{i.key}</span>}
              <span className={`rl-ncert c-${i.certainty}`}>{NOTES_CERTAINTY_LABEL[i.certainty]}</span>
              {!i.defaultIncluded && !i.included && i.certainty !== 'confirmed' ? <span className="faint">left out by default: inclusion not confirmed</span> : null}
              {i.isNew ? <span className="is-flag">New since the saved draft</span> : null}
              {i.unreadable ? <span className="is-flag f-failed">Issue could not be read</span> : null}
            </div>
            <p className="rl-nitem-text">{shown}</p>
            <div className="rl-nitem-foot">
              <span className="faint">{i.builds.length ? `in ${i.builds.join(', ')}` : 'in no selected build'}{i.attempts.length ? ` · attempt ${i.attempts.join(', ')}` : ''}{i.text ? ' · reworded here' : i.note ? ' · the issue’s release note' : ' · its title'}</span>
              {i.missingNote ? <span className="is-flag f-stale"><AlertTriangle size={10} aria-hidden /> No release note: its title stands in</span> : null}
              {i.missingNote && onIssue ? <button className="btn sm ghost" onClick={() => onIssue(i.issueId)}>Write its release note</button> : null}
              {!frozen && onReword ? (editing === i.issueId ? null : <button className="btn sm ghost" onClick={() => setEditing(i.issueId)} aria-label={`Reword ${i.key} for these notes`}><PencilLine size={11} /> Reword</button>) : null}
            </div>
            {editing === i.issueId && onReword ? (
              <form className="rl-reword" onSubmit={(e) => { e.preventDefault(); const v = (new FormData(e.currentTarget).get('text') as string).trim(); onReword(i, v || null); setEditing(undefined); }}>
                <input name="text" defaultValue={i.text ?? i.note ?? ''} maxLength={2000} aria-label={`Wording for ${i.key}`} autoFocus />
                <button type="submit" className="btn sm">Use this wording</button>
                {i.text ? <button type="button" className="btn sm ghost" onClick={() => { onReword(i, null); setEditing(undefined); }}>Use the issue’s note</button> : null}
                <button type="button" className="btn sm ghost" onClick={() => setEditing(undefined)}>Cancel</button>
              </form>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** Copy and Download of one exact notes revision, each labelled Draft or Finalized with its revision (pure apart from Copy). */
export function NotesExportBar({ projectId, releaseId, revisions, selected, onSelect, onCopy, dirty }: { projectId: string; releaseId: string; revisions: NotesRevisionInfo[]; selected: number; onSelect: (n: number) => void; onCopy: (fmt: 'md' | 'txt', rev: NotesRevisionInfo) => void; dirty?: boolean }) {
  const rev = revisions.find((r) => r.revision === selected) ?? revisions[0];
  if (!rev) return null;
  return (
    <div className="rl-export" role="group" aria-label="Copy or download the notes">
      <label className="is-filter"><span className="sr-only">Notes revision</span>
        <select value={rev.revision} onChange={(e) => onSelect(Number(e.target.value))} aria-label="Notes revision to copy or download">{revisions.map((r) => <option key={r.revision} value={r.revision}>{revisionWords(r)}</option>)}</select>
      </label>
      <span className={`rl-state s-${rev.state.toLowerCase()}`}>{rev.state === 'Finalized' ? <Lock size={11} aria-hidden /> : <FileText size={11} aria-hidden />} {rev.state}</span>
      {(['md', 'txt'] as const).map((f) => <button key={`c${f}`} className="btn sm ghost" onClick={() => onCopy(f, rev)} title="Copies the saved text of this revision exactly"><Copy size={11} /> {notesActionLabel('Copy', f, rev)}</button>)}
      {(['md', 'txt'] as const).map((f) => <a key={`d${f}`} className="btn sm ghost" href={notesUrl(projectId, releaseId, f, { revision: rev.revision, download: true })} download><Download size={11} /> {notesActionLabel('Download', f, rev)}</a>)}
      {dirty ? <span className="faint">Copy and Download take the saved revision, not your unsaved changes.</span> : null}
    </div>
  );
}

/** A live refresh must never move an open confirmation to another revision. */
export function sameNotesReview(review: ReleaseDraftView, current: ReleaseDraftView): boolean {
  return !current.frozen && !review.frozen && current.doc.projectId === review.doc.projectId && current.release.id === review.release.id
    && current.release.revision === review.release.revision && current.notesRevision === review.notesRevision
    && typeof review.savedBody === 'string' && current.savedBody === review.savedBody;
}

export function NotesEditor({ projectId, projectName, releaseId, visible, tick, onIssue, onChanged }: { projectId: string; projectName: string; releaseId: string; visible: boolean; tick: number; onIssue: (issueId: string) => void; onChanged: () => void }) {
  const toast = useApp((s) => s.toast);
  const draft = useRead<ReleaseDraftView>(`${projectId}/${releaseId}`, readDraft(projectId, releaseId), visible, tick);
  const [edits, setEdits] = useState<Edits>({});
  const [intro, setIntro] = useState<string>();
  const [selected, setSelected] = useState<number>();
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [conflict, setConflict] = useState<string>();
  const [finalizing, setFinalizing] = useState<ReleaseDraftView>();
  const [editRevision, setEditRevision] = useState<number>();
  const d = draft.value?.doc.projectId === projectId && draft.value.release.id === releaseId ? draft.value : undefined;
  // a new notes revision (saved here or elsewhere) starts the edit afresh
  useEffect(() => { setSelected(undefined); }, [d?.notesRevision, d?.frozen]);
  const edit = useMemo(() => (d ? editOf(d.doc, edits, intro) : { items: [] }), [d, edits, intro]);
  const dirty = isDirty(edit);
  const applied = useMemo(() => (d && !d.frozen ? applyNotesEdit(d.doc, edit, 'owner') : undefined), [d, edit]);
  const doc = applied?.doc ?? d?.doc;
  const rendered = useMemo(() => {
    if (!d || !doc || d.frozen) return d?.markdown ?? '';
    const label: NotesLabel = { state: 'Draft', project: projectName, release: d.release.label, channel: d.release.channel, builds: d.doc.builds.map((b) => b.label), revision: d.notesRevision };
    return renderNotes(notesBody(doc), label, 'md', draftChecks(doc));
  }, [doc, d, projectName]);

  if (!d) return draft.error ? <div className="sw-panel-unavailable" role="alert"><p>The notes could not be read: {draft.error}</p><button className="btn sm" onClick={draft.reload}>Try again</button></div> : <div className="sw-panel-loading pulse" role="status">Drafting the notes from the builds…</div>;
  const revisions = d.revisions.length ? d.revisions : [{ revision: d.notesRevision, state: d.frozen ? 'Finalized' as const : 'Draft' as const, current: true, builds: d.doc.builds.map((b) => b.label), structured: d.saved }];
  const sel = selected ?? (revisions.find((r) => r.state === 'Finalized')?.revision ?? d.notesRevision);

  // A refresh can arrive after typing starts and before Save. Keep the original revision until an explicit retry.
  const beginEdit = () => { if (!dirty) setEditRevision(d.release.revision); };
  const save = async () => {
    setBusy(true); setProblem(undefined); setConflict(undefined);
    try {
      const next = await issueNotesApi.saveDraft(projectId, releaseId, { expectedRevision: editRevision ?? d.release.revision, ...(edit.intro !== undefined ? { intro: edit.intro } : {}), items: edit.items });
      draft.adopt(next); setEdits({}); setIntro(undefined); onChanged();
      toast(`Notes draft saved as revision ${next.notesRevision}.`, 'info');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CONFLICT') { setConflict(e.message); draft.reload(); }
      else setProblem(e instanceof ApiError && e.issues?.length ? `${e.message}` : (e as Error).message);
    } finally { setBusy(false); }
  };
  const copy = async (fmt: 'md' | 'txt', rev: NotesRevisionInfo) => {
    try { const text = await issueNotesApi.text(projectId, releaseId, fmt, rev.revision); await navigator.clipboard.writeText(text); toast(`Copied the ${rev.state.toLowerCase()} notes, revision ${rev.revision}, as ${fmt === 'md' ? 'Markdown' : 'plain text'}.`, 'info'); }
    catch (e) { toast(`Nothing was copied: ${(e as Error).message}`, 'warn'); }
  };
  const changed = finalizing && !sameNotesReview(finalizing, d);
  const finalize = async () => {
    if (!finalizing || changed || dirty || busy) return;
    const { release, notesRevision } = finalizing;
    setBusy(true); setProblem(undefined);
    try { await issuesApi.finalizeRelease(projectId, release.id, release.revision); setFinalizing(undefined); draft.reload(); onChanged(); toast(`${release.label} finalized. Notes revision ${notesRevision} is frozen.`, 'info'); }
    catch (e) { if (e instanceof ApiError && e.code === 'CONFLICT') { setConflict(e.message); setFinalizing(undefined); draft.reload(); } else setProblem((e as Error).message); }
    finally { setBusy(false); }
  };

  const fin = d.frozen;
  return (
    <section className="is-sec rl-notes" aria-labelledby="rl-notes-h">
      <div className="is-sec-head">
        <h4 id="rl-notes-h">Release notes</h4>
        <span className={`rl-state s-${fin ? 'finalized' : 'draft'}`}>{fin ? <><Lock size={11} aria-hidden /> Finalized, frozen</> : <><FileText size={11} aria-hidden /> Draft, not finalized</>}</span>
        <span className="faint">notes revision {d.notesRevision}{d.doc.builds.length ? ` · from ${d.doc.builds.map((b) => b.label).join(', ')}` : ' · no builds selected'}</span>
      </div>
      {fin ? <p className="rl-plain">These notes are final and locked with the builds they describe. Moving planned work or correcting a build later won't change them. Different notes need a new release.</p> : (
        <p className="faint rl-note">Drafted from what the release’s builds actually hold, refreshed each time and keeping your saved choices. Only confirmed items are in by default; uncertain, candidate and manually asserted ones are marked and left out until you include them.{d.saved ? '' : ' This draft has not been saved yet.'}</p>
      )}
      {conflict ? (
        <div className="sw-banner warn" role="alert">
          <div className="grow">
            <p>{conflict} Nothing was saved. Review the current draft and your unsaved choices before saving again.</p>
            {intro !== undefined && intro !== d.doc.intro ? <p className="is-prose">Saved introduction · {d.doc.intro || '(empty)'}</p> : null}
          </div>
          <button className="btn sm ghost" onClick={() => { setEditRevision(d.release.revision); setConflict(undefined); }}>OK</button>
        </div>
      ) : null}
      {!fin ? (
        <label className="is-field"><span>Introduction <i className="faint">(optional; the owner’s words)</i></span><textarea rows={2} disabled={busy} value={intro ?? d.doc.intro} onChange={(e) => { beginEdit(); setIntro(e.target.value); }} maxLength={4000} /></label>
      ) : d.doc.intro ? <p className="is-prose">{d.doc.intro}</p> : null}
      {doc ? <NotesItemsView doc={doc} frozen={fin} onToggle={(i, on) => { beginEdit(); setEdits((m) => ({ ...m, [i.issueId]: { ...m[i.issueId], included: on } })); }} onReword={(i, text) => { beginEdit(); setEdits((m) => ({ ...m, [i.issueId]: { ...m[i.issueId], text } })); }} onIssue={onIssue} /> : null}
      {d.doc.dropped.length ? <p className="is-warn-line">No longer held by the builds, so left out: {d.doc.dropped.map((x) => x.key).join(', ')}.</p> : null}
      {applied?.problems.length ? <p className="is-warn-line" role="alert">{applied.problems.join(' ')}</p> : null}
      {problem ? <p className="is-warn-line" role="alert">{problem}</p> : null}
      {!fin ? (
        <div className="is-sheet-foot">
          <button className="btn sm primary" disabled={busy || !!conflict || !dirty || !applied?.doc} onClick={() => void save()}>{busy ? 'Saving…' : 'Save draft'}</button>
          <button className="btn sm ghost" onClick={() => setPreview(!preview)} aria-expanded={preview}><Eye size={11} /> {preview ? 'Hide preview' : 'Preview'}</button>
          <button className="btn sm ghost" disabled={busy} onClick={() => draft.reload()} title="Draft again from what the builds hold now"><RefreshCw size={11} /> Refresh from the builds</button>
          {dirty ? <button className="btn sm ghost" onClick={() => { setEdits({}); setIntro(undefined); setConflict(undefined); }}>Drop my changes</button> : null}
          <span className="grow" />
          <button className="btn sm" disabled={busy || dirty || !!finalizing} onClick={() => setFinalizing(d)} title={dirty ? 'Save or drop your changes first: finalizing freezes the saved text' : 'Shows the exact text first'}><Lock size={11} /> Finalize… <span className="faint">(owner only)</span></button>
        </div>
      ) : null}
      {preview && !fin ? (
        <div className="rl-preview" aria-label="Preview of the notes as they would be saved">
          <p className="faint rl-note">Preview of {dirty ? 'your unsaved draft' : `the saved draft, revision ${d.notesRevision}`}, rendered as the saved file would be. The check section at its end is not part of the notes.</p>
          <pre>{rendered}</pre>
        </div>
      ) : null}
      {finalizing ? (
        <div className="is-sheet rl-sheet rl-finalize" role="dialog" aria-label={`Finalize ${finalizing.release.label}`}>
          <h4><Lock size={13} /> Finalize {finalizing.release.label} · notes revision {finalizing.notesRevision}</h4>
          <p className="is-plain">Finalizing freezes this saved text with {finalizing.doc.builds.map((b) => b.label).join(', ') || 'no builds'}. The export adds the release details, date and owner. Finalizing publishes nothing.</p>
          {changed ? <p className="is-warn-line" role="alert">The release changed while you were reviewing it. Cancel and review the current release before finalizing.</p>
            : dirty ? <p className="is-warn-line" role="alert">Cancel and save or drop your changes before finalizing.</p> : null}
          {finalizing.savedBody ? <pre className="rl-final-text">{finalizing.savedBody}</pre> : <p className="is-warn-line">There is no saved text. The export will say “No user-facing changes are listed.”</p>}
          <div className="is-sheet-foot">
            <button className="btn sm primary" disabled={busy || changed || dirty} onClick={() => void finalize()}>Finalize revision {finalizing.notesRevision}</button>
            <button className="btn sm ghost" disabled={busy} onClick={() => setFinalizing(undefined)}>Cancel</button>
          </div>
        </div>
      ) : null}
      {fin ? <pre className="rl-final-text" aria-label="The finalized notes">{d.markdown}</pre> : null}
      <NotesExportBar projectId={projectId} releaseId={releaseId} revisions={revisions} selected={sel} onSelect={setSelected} onCopy={(f, r) => void copy(f, r)} dirty={dirty} />
    </section>
  );
}

/**
 * A planned version's planning preview: intended scope, not notes. Labelled a preview everywhere; it cannot be saved as
 * notes (there is no save here) and its download says Preview in its name and first line.
 */
export function PlanningPreview({ projectId, versionId, label }: { projectId: string; versionId: string; label: string }) {
  const [state, setState] = useState<{ markdown?: string; error?: string; loading?: boolean }>({});
  const load = async () => {
    setState({ loading: true });
    try { const r = await issueNotesApi.preview(projectId, versionId); setState({ markdown: r.markdown }); }
    catch (e) { setState({ error: (e as Error).message }); }
  };
  return (
    <section className="is-sec" aria-labelledby="rl-pp-h">
      <div className="is-sec-head"><h4 id="rl-pp-h">Planning preview</h4><span className="rl-state s-preview">Preview, not release notes</span></div>
      <p className="faint rl-note">What notes for {label} would say if every planned issue shipped. Nothing here was built, and a preview can never be saved as notes: notes come from a release’s builds.</p>
      {state.markdown ? <pre className="rl-preview-text">{state.markdown}</pre> : state.error ? <p className="is-warn-line" role="alert">{state.error}</p> : null}
      <div className="is-sheet-foot">
        {!state.markdown ? <button className="btn sm ghost" disabled={state.loading} onClick={() => void load()}><Eye size={11} /> {state.loading ? 'Reading…' : 'Show the planning preview'}</button> : <button className="btn sm ghost" onClick={() => void load()}><RefreshCw size={11} /> Read it again</button>}
        <a className="btn sm ghost" href={versionPreviewUrl(projectId, versionId, 'md', true)} download><Download size={11} /> Download Markdown (Preview)</a>
        <a className="btn sm ghost" href={versionPreviewUrl(projectId, versionId, 'txt', true)} download><Download size={11} /> Download plain text (Preview)</a>
      </div>
    </section>
  );
}
