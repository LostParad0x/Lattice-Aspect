import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Bug, FileText, MessageSquareQuote, RotateCcw, Trash2, X } from 'lucide-react';
import type { IssuePriority, IssueType } from '@shared/issues';
import { AttachButton, useDropZone } from '../attachments/Attachments';
import { useApp } from '../store';
import { addFiles, discardDraft, editDraft, loadDraft, removeFile, saveState, submitDraft, useDraft, type CaptureDraft, type CaptureFields } from './drafts';
import { bytes, PRIORITIES, PRIORITY_LABEL, TYPE_LABEL, TYPES } from './view';

/**
 * Quick capture (2026-11-19, package B1): title first; project (the one the panel follows unless chosen), type, and
 * optionally priority, the affected build or environment, a description and files (paste, drop or pick). Only a title and
 * a project are needed. The draft is kept as it is typed (drafts.ts), so closing the panel, reloading or a failed save
 * loses nothing; a retry sends the same request key, so a timeout never makes two issues. Filing starts nothing.
 */

export interface CaptureProject { id: string; name: string; prefix?: string }

export function QuickCapture({ draftId, projects, defaultProject, onOpen, onBack, onAnother }: { draftId: string; projects: CaptureProject[]; defaultProject?: string; onOpen: (projectId: string, issueId: string, key: string) => void; onBack: () => void; onAnother: () => void }) {
  const draft = useDraft(draftId);
  const [gone, setGone] = useState(false);
  const [note, setNote] = useState<string>();
  const ask = useApp((s) => s.ask);
  const root = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (draft) return;
    let live = true;
    void loadDraft(draftId).then((d) => { if (live && !d) setGone(true); });
    return () => { live = false; };
  }, [draftId, draft]);
  // the project the panel follows fills an empty project once
  useEffect(() => { if (draft && !draft.fields.projectId && defaultProject && !draft.created) editDraft(draftId, { projectId: defaultProject }); }, [draft, defaultProject, draftId]);
  if (gone) return <div className="sw-panel-unavailable"><p>This draft was filed or discarded.</p><button className="btn sm" onClick={onBack}>Back to the issues</button></div>;
  if (!draft) return <div className="sw-panel-loading pulse" role="status">Opening the draft…</div>;
  const discard = async () => {
    const r = await ask({ title: 'Discard this draft?', message: 'Its text and the files waiting with it are dropped. Nothing was filed from it.', confirmLabel: 'Discard draft', danger: true, doc: root.current?.ownerDocument });
    if (!r.ok) return;
    await discardDraft(draftId);
    onBack();
  };
  return (
    <CaptureView
      draft={draft}
      projects={projects}
      formRef={root}
      note={note}
      onEdit={(patch) => editDraft(draftId, patch)}
      onFiles={(files) => setNote(addFiles(draftId, files))}
      onRemoveFile={(key) => removeFile(draftId, key)}
      onSubmit={() => void submitDraft(draftId)}
      onDiscard={() => void discard()}
      onOpen={() => draft.created && onOpen(draft.created.projectId, draft.created.issueId, draft.created.key)}
      onBack={onBack}
      onAnother={onAnother}
    />
  );
}

export interface CaptureViewProps {
  draft: CaptureDraft; projects: CaptureProject[]; note?: string; formRef?: React.Ref<HTMLFormElement>;
  onEdit: (patch: Partial<CaptureFields>) => void; onFiles: (files: File[]) => void; onRemoveFile: (key: string) => void;
  onSubmit: () => void; onDiscard: () => void; onOpen: () => void; onBack: () => void; onAnother: () => void;
}

/** The capture form drawn from a draft (tests render it from fixtures). */
export function CaptureView({ draft, projects, note, formRef, onEdit, onFiles, onRemoveFile, onSubmit, onDiscard, onOpen, onBack, onAnother }: CaptureViewProps) {
  const f = draft.fields, locked = !!draft.created || draft.state === 'saving';
  const state = saveState(draft);
  const drop = useDropZone(onFiles, draft.state === 'saving' || draft.state === 'saved');
  const src = draft.source;
  const known = projects.some((p) => p.id === f.projectId);
  const titleId = `is-cap-title-${draft.id}`;
  return (
    <form
      ref={formRef}
      className={`is-capture${drop.dragging ? ' dragging' : ''}`}
      aria-label="File an issue"
      onSubmit={(e) => { e.preventDefault(); onSubmit(); }}
      onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); onSubmit(); } }}
      {...drop.handlers}
    >
      <header className="is-cap-head">
        <button type="button" className="sw-icon-btn" onClick={onBack} aria-label="Back to the issues" title="Back to the issues (the draft is kept)"><ArrowLeft size={14} /></button>
        <h3><Bug size={14} aria-hidden /> File an issue</h3>
        <span className="grow" />
        <span className={`is-save t-${state.tone}`} role="status" aria-live="polite">{state.text}</span>
      </header>
      <div className="is-cap-body">
        <label className="is-field is-title-field" htmlFor={titleId}>
          <span>Title</span>
          <input id={titleId} autoFocus value={f.title} maxLength={200} disabled={locked} onChange={(e) => onEdit({ title: e.target.value })} placeholder="What is wrong, or what is wanted?" required />
        </label>
        <div className="is-cap-row">
          <label className="is-field">
            <span>Project</span>
            <select className="select" value={f.projectId} disabled={locked} onChange={(e) => onEdit({ projectId: e.target.value })}>
              <option value="">Choose a project</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}{p.prefix ? ` (${p.prefix})` : ''}</option>)}
              {f.projectId && !known ? <option value={f.projectId}>{f.projectId}</option> : null}
            </select>
          </label>
          <fieldset className="is-field is-seg" disabled={locked}>
            <legend>Type</legend>
            <div role="radiogroup" aria-label="Type">
              {TYPES.map((t: IssueType) => <button key={t} type="button" role="radio" aria-checked={f.type === t} className={f.type === t ? 'on' : ''} onClick={() => onEdit({ type: t })}>{TYPE_LABEL[t]}</button>)}
            </div>
          </fieldset>
          <label className="is-field">
            <span>Priority <i className="faint">optional</i></span>
            <select className="select" value={f.priority} disabled={locked} onChange={(e) => onEdit({ priority: e.target.value as IssuePriority })}>
              {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
            </select>
          </label>
        </div>
        <label className="is-field">
          <span>Description <i className="faint">optional</i></span>
          <textarea rows={3} value={f.description} maxLength={20000} disabled={locked} onChange={(e) => onEdit({ description: e.target.value })} placeholder="What happened, what you expected, how to see it again." />
        </label>
        <div className="is-cap-row">
          <label className="is-field"><span>Affected build <i className="faint">optional</i></span><input value={f.buildLabel} maxLength={40} disabled={locked} onChange={(e) => onEdit({ buildLabel: e.target.value })} placeholder="The version you were using" /></label>
          <label className="is-field"><span>Environment <i className="faint">optional</i></span><input value={f.environment} maxLength={120} disabled={locked} onChange={(e) => onEdit({ environment: e.target.value })} placeholder="Desktop app on this PC" /></label>
        </div>
        {src?.kind === 'message' ? (
          <section className="is-import" aria-label="What is imported from the message">
            <div className="is-import-head"><MessageSquareQuote size={13} aria-hidden /> From {src.conversationKind === 'observed' ? 'a message' : `message #${src.seq}`} by {src.who} in {src.label}</div>
            <blockquote className="is-import-text">{src.text}</blockquote>
            <p className="faint">{src.selected ? 'Only the selected text' : 'The whole message'}{src.truncated ? ' (its first 20,000 characters)' : ''} is imported, kept as evidence text with a reference to the message. Nothing else of the conversation is.</p>
          </section>
        ) : null}
        {src?.kind === 'task' ? (
          <section className="is-import" aria-label="The task this issue links">
            <div className="is-import-head"><FileText size={13} aria-hidden /> Links T{src.number} “{src.title}” in {src.teamName} when filed</div>
            <p className="faint">Linking records the connection on both sides. It does not start, assign or send anything.</p>
          </section>
        ) : null}
        <section className="is-files" aria-label="Files">
          <div className="is-files-head">
            <AttachButton onFiles={onFiles} disabled={draft.state === 'saving' || draft.state === 'saved'} />
            <span className="faint">Paste a screenshot, drop files here, or pick them. Up to 25 MB each.</span>
          </div>
          {draft.files.length ? (
            <ul className="is-file-list">
              {draft.files.map((x) => (
                <li key={x.key} className={`is-file s-${x.state}`}>
                  <span className="is-file-name" title={x.name}>{x.name}</span>
                  <span className="faint">{bytes(x.size)}</span>
                  <span className="is-file-state">{x.state === 'uploading' ? `Uploading ${Math.round((x.progress ?? 0) * 100)}%` : x.state === 'done' ? 'Uploaded' : x.state === 'failed' ? `Not uploaded: ${x.error ?? 'failed'}` : 'Waits for the save'}</span>
                  {x.state === 'waiting' || x.state === 'failed' ? <button type="button" className="sw-icon-btn" onClick={() => onRemoveFile(x.key)} aria-label={`Remove ${x.name}`}><X size={12} /></button> : null}
                </li>
              ))}
            </ul>
          ) : null}
          {draft.lostFiles?.length ? <p className="is-warn-line" role="note">Files from before the page reloaded are not kept with a draft: {draft.lostFiles.join(', ')}. Add them again.</p> : null}
          {note ? <p className="is-warn-line" role="alert">{note}</p> : null}
        </section>
      </div>
      <footer className="is-cap-foot">
        {draft.state === 'saved' && draft.created ? (
          <>
            <button type="button" className="btn sm primary" onClick={onOpen}>Open {draft.created.key}</button>
            <button type="button" className="btn sm" onClick={onAnother}>File another</button>
          </>
        ) : draft.state === 'failed' ? (
          <>
            <button type="submit" className="btn sm primary"><RotateCcw size={12} /> Try again</button>
            {!draft.created ? <button type="button" className="btn sm ghost" onClick={onDiscard}><Trash2 size={12} /> Discard draft</button> : null}
          </>
        ) : (
          <>
            <button type="submit" className="btn sm primary" disabled={draft.state === 'saving' || !f.title.trim() || !f.projectId}>File issue</button>
            <button type="button" className="btn sm ghost" disabled={draft.state === 'saving'} onClick={onDiscard}><Trash2 size={12} /> Discard draft</button>
          </>
        )}
        <span className="grow" />
        <span className="faint is-cap-hint">Ctrl+Enter files it. Filing an issue starts nothing.</span>
      </footer>
    </form>
  );
}
