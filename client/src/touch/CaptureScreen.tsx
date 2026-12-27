import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ISSUE_LIMITS, ISSUE_PRIORITIES, ISSUE_TYPES, type IssuePriority, type IssueProjectSummary, type IssueType } from '@shared/issues';
import { TOUCH_LIMITS, captureStatus, hasContent, type QueuedFile, type TouchDraft } from './capture';
import type { CaptureController } from './capture';
import { Banner, Choice, PRIORITY_LABEL, TYPE_LABEL, bytes } from './ui';

/**
 * The capture screen (docs/issues/notes/E.md "Capture"): title first, the project, the type, then optional priority, the
 * affected build and what happened; photos or files; one button that saves to the PC. Its state is the controller's
 * (capture.ts) and is said in words: Draft, Pending, Saved, Partly saved, Failed.
 */
export interface CaptureProps {
  capture: CaptureController;
  projects?: IssueProjectSummary[];
  buildLabels?: string[];
  reachable: boolean;
  onOpen: (projectId: string, issueId: string) => void;
}

const sizeLimit = `${TOUCH_LIMITS.fileBytes / 1024 / 1024} MB`;
const keptLimit = `${TOUCH_LIMITS.keptBytes / 1024 / 1024} MB`;

/** The project a new capture starts with: the last one used, else the registered project with the most open issues. */
export function defaultProject(projects: readonly IssueProjectSummary[], last?: string): string {
  const live = projects.filter((p) => p.registered && !p.archived);
  if (last && live.some((p) => p.projectId === last)) return last;
  return [...live].sort((a, b) => b.counts.open - a.counts.open || a.name.localeCompare(b.name))[0]?.projectId ?? '';
}

export function Capture(props: CaptureProps) {
  const { capture, projects } = props;
  const d = useSyncExternalStore(capture.subscribe, capture.getSnapshot, capture.getSnapshot);
  const [notes, setNotes] = useState<string[]>([]);
  const [more, setMore] = useState(() => !!(d.fields.description || d.fields.buildLabel || d.fields.priority !== 'none'));

  useEffect(() => {
    if (!projects?.length || d.fields.projectId || !capture.editable) return;
    const id = defaultProject(projects, capture.prefs().projectId);
    if (id) capture.edit({ projectId: id });
  }, [projects, d.fields.projectId, capture]);

  return <CaptureView {...props} draft={d} notes={notes} setNotes={setNotes} more={more} setMore={setMore} />;
}

export interface CaptureViewProps extends CaptureProps { draft: TouchDraft; notes: string[]; setNotes: (n: string[]) => void; more: boolean; setMore: (v: boolean) => void }

export function CaptureView({ capture, projects, buildLabels, reachable, onOpen, draft: d, notes, setNotes, more, setMore }: CaptureViewProps) {
  const picker = useRef<HTMLInputElement>(null);
  const status = captureStatus(d);
  const locked = !!d.created || !!d.sent || d.phase === 'pending';
  const live = (projects ?? []).filter((p) => p.registered && !p.archived);
  const chosen = live.find((p) => p.projectId === d.fields.projectId) ?? projects?.find((p) => p.projectId === d.fields.projectId);
  const add = async (list: FileList | null) => {
    if (!list?.length) return;
    setNotes(await capture.addFiles([...list].map((f) => ({ blob: f, name: f.name, type: f.type }))));
    if (picker.current) picker.current.value = '';
  };
  const canAdd = d.phase !== 'pending' && d.phase !== 'saved' && d.files.length < TOUCH_LIMITS.files;

  return (
    <form className="tv-capture" onSubmit={(e) => { e.preventDefault(); void capture.submit(); }} aria-label="Capture an issue">
      <p className="tv-note">Saved to Lattice Aspect on your PC. The PC must be reachable to save. Until then this draft stays on this device only.</p>

      {d.phase === 'editing' && !d.error ? (hasContent(d) ? <p className="tv-draft-mark" role="status">Draft on this device · not on the PC yet</p> : null) : (
        <Banner tone={d.error && d.phase === 'editing' ? 'bad' : status.tone} title={d.error && d.phase === 'editing' ? 'Not sent' : status.title}
          actions={<>
            {d.phase === 'failed' ? <button type="submit" className="tv-btn tv-primary" disabled={!reachable && !d.created}>Retry</button> : null}
            {d.phase === 'partial' ? <button type="button" className="tv-btn tv-primary" onClick={() => void capture.submit()}>Retry files</button> : null}
            {d.created && d.phase !== 'pending' ? <button type="button" className="tv-btn" onClick={() => onOpen(d.created!.projectId, d.created!.issueId)}>Open {d.created.key}</button> : null}
            {d.phase === 'saved' ? <button type="button" className="tv-btn tv-primary" onClick={() => { setNotes([]); setMore(false); capture.discard(); }}>Capture another</button> : null}
          </>}>
          {d.error && d.phase === 'editing' ? d.error : status.text}
        </Banner>
      )}

      <label className="tv-field">
        <span>Title</span>
        <input type="text" value={d.fields.title} maxLength={ISSUE_LIMITS.title} disabled={locked} placeholder="What went wrong, or what would help?" enterKeyHint="next" autoComplete="off" onChange={(e) => capture.edit({ title: e.target.value })} />
      </label>

      <label className="tv-field">
        <span>Project</span>
        {projects ? (
          <select value={d.fields.projectId} disabled={locked} onChange={(e) => capture.edit({ projectId: e.target.value })}>
            {!chosen ? <option value="">Choose a project</option> : null}
            {chosen && !live.includes(chosen) ? <option value={chosen.projectId}>{chosen.name} (archived)</option> : null}
            {live.map((p) => <option key={p.projectId} value={p.projectId}>{p.name} · {p.prefix}</option>)}
          </select>
        ) : <select disabled value=""><option value="">{reachable ? 'Loading projects…' : 'Projects load when the PC is reachable'}</option></select>}
      </label>

      <div className="tv-field">
        <span id="tv-type-label">Type</span>
        <Choice label="Type" value={d.fields.type} disabled={locked} options={ISSUE_TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] }))} onChange={(type: IssueType) => capture.edit({ type })} />
      </div>

      <button type="button" className="tv-disclose" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Fewer details' : 'More details: priority, affected build, what happened'}</button>
      {more ? (
        <div className="tv-more">
          <label className="tv-field">
            <span>Priority (optional)</span>
            <select value={d.fields.priority} disabled={locked} onChange={(e) => capture.edit({ priority: e.target.value as IssuePriority })}>
              {ISSUE_PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
            </select>
          </label>
          <label className="tv-field">
            <span>Affected build (optional)</span>
            <input type="text" value={d.fields.buildLabel} maxLength={40} disabled={locked} placeholder="B104" list="tv-builds" autoComplete="off" onChange={(e) => capture.edit({ buildLabel: e.target.value })} />
            {buildLabels?.length ? <datalist id="tv-builds">{buildLabels.map((b) => <option key={b} value={b} />)}</datalist> : null}
          </label>
          <label className="tv-field">
            <span>What happened (optional)</span>
            <textarea rows={4} value={d.fields.description} maxLength={ISSUE_LIMITS.description} disabled={locked} placeholder="Steps, what you expected, what you saw" onChange={(e) => capture.edit({ description: e.target.value })} />
          </label>
        </div>
      ) : null}

      <div className="tv-field">
        <span>Photos and files</span>
        {d.files.length ? <ul className="tv-files" aria-label="Queued files">{d.files.map((f) => <FileRow key={f.key} file={f} capture={capture} busy={d.phase === 'pending'} />)}</ul> : null}
        <input ref={picker} type="file" multiple hidden onChange={(e) => void add(e.target.files)} aria-hidden="true" tabIndex={-1} />
        <button type="button" className="tv-btn tv-wide" disabled={!canAdd} onClick={() => picker.current?.click()}>Add a photo or file</button>
        <p className="tv-hint">Up to {TOUCH_LIMITS.files} files of {sizeLimit} each. Kept on this device until they upload (up to {keptLimit} in all. Past that a file must be chosen again if the page reloads).</p>
        {notes.map((n) => <p key={n} className="tv-hint tv-warn-text" role="status">{n}</p>)}
      </div>

      <div className="tv-actions">
        {!d.created ? (
          <button type="submit" className="tv-btn tv-primary tv-wide" disabled={d.phase === 'pending' || !reachable}>{d.phase === 'pending' ? 'Saving…' : d.phase === 'failed' ? 'Retry save' : 'Save to Lattice Aspect'}</button>
        ) : null}
        {!reachable && !d.created ? <p className="tv-hint">The PC cannot be reached. The draft stays here. Save it when the PC is back.</p> : null}
        {hasContent(d) && d.phase !== 'pending' && d.phase !== 'saved' ? (
          <button type="button" className="tv-btn tv-quiet tv-wide" onClick={() => { if (window.confirm(d.created ? `Forget the files still waiting? ${d.created.key} stays on the PC.` : 'Discard this draft? It has not been saved on the PC.')) { setNotes([]); capture.discard(); } }}>{d.created ? 'Forget the rest' : 'Discard draft'}</button>
        ) : null}
      </div>
    </form>
  );
}

const FILE_STATE: Record<QueuedFile['state'], string> = { queued: 'Waiting to upload', uploading: 'Uploading', saved: 'Saved on the PC', failed: 'Upload failed', reselect: 'Choose it again' };

function FileRow({ file: f, capture, busy }: { file: QueuedFile; capture: CaptureController; busy: boolean }) {
  const again = useRef<HTMLInputElement>(null);
  const [url, setUrl] = useState<string>();
  const blob = capture.blob(f.key);
  useEffect(() => {
    if (!blob || !f.type.startsWith('image/')) { setUrl(undefined); return; }
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob, f.type]);
  const tone = f.state === 'saved' ? 'ok' : f.state === 'failed' || f.state === 'reselect' ? 'bad' : f.state === 'uploading' ? 'busy' : 'quiet';
  return (
    <li className={`tv-file tv-${tone}`}>
      <div className="tv-thumb" aria-hidden="true">{url ? <img src={url} alt="" /> : <span>{(f.name.split('.').pop() ?? 'file').slice(0, 4).toUpperCase()}</span>}</div>
      <div className="tv-file-text">
        <strong>{f.name}</strong>
        <span>{bytes(f.size)} · {FILE_STATE[f.state]}{f.state === 'uploading' && f.progress !== undefined ? ` ${Math.round(f.progress * 100)}%` : ''}{f.state === 'queued' ? (f.kept ? ' · kept on this device' : ' · in this page only') : ''}</span>
        {f.error && (f.state === 'failed' || f.state === 'reselect') ? <span className="tv-file-error">{f.error}</span> : null}
      </div>
      <div className="tv-file-actions">
        {f.state === 'failed' && blob ? <button type="button" className="tv-btn" disabled={busy} onClick={() => void capture.retryFile(f.key)}>Retry</button> : null}
        {f.state === 'reselect' || (f.state === 'failed' && !blob) ? (<>
          <input ref={again} type="file" hidden aria-hidden="true" tabIndex={-1} onChange={(e) => { const x = e.target.files?.[0]; if (x) void capture.reselect(f.key, { blob: x, name: x.name, type: x.type }); }} />
          <button type="button" className="tv-btn" disabled={busy} onClick={() => again.current?.click()}>Choose again</button>
        </>) : null}
        {f.state !== 'saved' && f.state !== 'uploading' ? <button type="button" className="tv-btn tv-quiet" disabled={busy} aria-label={`Remove ${f.name}`} onClick={() => capture.removeFile(f.key)}>Remove</button> : null}
      </div>
    </li>
  );
}
