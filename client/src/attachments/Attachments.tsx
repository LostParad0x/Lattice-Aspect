import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, FileText, Paperclip, X } from 'lucide-react';
import { formatBytes, type AttachmentKind, type MessageAttachments as Sent } from '@shared/attachments';
import { attachmentsApi, attachmentUrl, composerProblem, isImage, pastedName, type AttachmentView } from './attachments-api';
import './attachments.css';

/** One upload in the composer: its progress, or what went wrong (kept as a chip until dismissed). */
export interface Uploading { key: string; name: string; size: number; progress: number; error?: string; abort?: () => void }

/**
 * A composer's attachments (2026-11-07): the conversation's unsent attachments as the server keeps them (so a reload or
 * another window shows the same chips), the uploads in flight, and the composer's own words for what went wrong.
 */
export function useAttachments(kind: AttachmentKind, id: string | undefined, visible = true) {
  const [items, setItems] = useState<AttachmentView[]>([]);
  const [uploads, setUploads] = useState<Uploading[]>([]);
  const [issue, setIssue] = useState('');
  const live = useRef(id);
  live.current = id;
  const refresh = useCallback(async () => {
    if (!id) return;
    try { const r = await attachmentsApi.list(kind, id); if (live.current === id) setItems(r.attachments.filter(a => !a.sent)); }
    catch (e) { setIssue((e as Error).message); }
  }, [kind, id]);
  useEffect(() => { setItems([]); setUploads([]); setIssue(''); }, [kind, id]);
  useEffect(() => { if (visible) void refresh(); }, [visible, refresh]);
  const add = (files: File[]) => {
    if (!id || !files.length) return;
    const problem = composerProblem(files, items.length + uploads.filter(u => !u.error).length);
    if (problem) { setIssue(problem); return; }
    setIssue('');
    for (const file of files) {
      const key = crypto.randomUUID(), job = attachmentsApi.upload(kind, id, file, file.name, (p) => setUploads(us => us.map(u => u.key === key ? { ...u, progress: p } : u)));
      setUploads(us => [...us, { key, name: file.name, size: file.size, progress: 0, abort: job.abort }]);
      job.done.then((a) => {
        setUploads(us => us.filter(u => u.key !== key));
        if (live.current === id) setItems(xs => xs.some(x => x.id === a.id) ? xs : [...xs, a]);
      }, (e: Error & { code?: string }) => {
        setUploads(us => e.code === 'CANCELLED' ? us.filter(u => u.key !== key) : us.map(u => u.key === key ? { ...u, error: e.message, abort: undefined } : u));
      });
    }
  };
  const remove = async (fileId: string) => {
    if (!id) return;
    try { await attachmentsApi.remove(kind, id, fileId); setItems(xs => xs.filter(x => x.id !== fileId)); }
    catch (e) { setIssue((e as Error).message); void refresh(); }
  };
  const dismiss = (key: string) => setUploads(us => { us.find(u => u.key === key)?.abort?.(); return us.filter(u => u.key !== key); });
  // Send takes its chips out of the composer at once (package A, 2026-11-12); the server's list, read again after the send,
  // gives back those of a send that was not taken
  const hide = (ids: readonly string[]) => { if (ids.length) setItems(xs => xs.filter(x => !ids.includes(x.id))); };
  return { items, uploads, issue, setIssue, add, remove, dismiss, refresh, hide, ids: items.map(a => a.id), uploading: uploads.some(u => !u.error) };
}
export type ComposerAttachments = ReturnType<typeof useAttachments>;

/** The paperclip: the operating system's file picker, several files at once. */
export function AttachButton({ onFiles, disabled }: { onFiles: (files: File[]) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <button type="button" className="sw-icon-btn att-button" title="Attach files (or drop them on the message box, or paste an image)" aria-label="Attach files" disabled={disabled} onClick={() => input.current?.click()}><Paperclip size={15} /></button>
    <input ref={input} type="file" multiple hidden tabIndex={-1} aria-hidden onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ''; if (files.length) onFiles(files); }} />
  </>;
}

/** Drop files on the composer, or paste an image into it. Text pastes and other drags are left alone. */
export function useDropZone(onFiles: (files: File[]) => void, disabled?: boolean) {
  const [dragging, setDragging] = useState(false);
  const hasFiles = (e: React.DragEvent) => [...e.dataTransfer.types].includes('Files');
  return {
    dragging,
    handlers: {
      onDragOver: (e: React.DragEvent) => { if (disabled || !hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; if (!dragging) setDragging(true); },
      onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); },
      onDrop: (e: React.DragEvent) => { if (disabled || !hasFiles(e)) return; e.preventDefault(); setDragging(false); const files = [...e.dataTransfer.files]; if (files.length) onFiles(files); },
      onPaste: (e: React.ClipboardEvent) => {
        if (disabled) return;
        const images = [...e.clipboardData.files].filter(f => f.type.startsWith('image/'));
        if (!images.length || e.clipboardData.types.includes('text/plain')) return;
        e.preventDefault();
        const at = new Date();
        onFiles(images.map((f, i) => new File([f], images.length > 1 ? pastedName(f, at).replace(/(\.\w+)$/, `-${i + 1}$1`) : pastedName(f, at), { type: f.type })));
      },
    },
  };
}

/** The composer's chips: each attachment with its name and size and a remove control, and each upload's progress. */
export function AttachmentChips({ kind, id, state, disabled }: { kind: AttachmentKind; id: string; state: Pick<ComposerAttachments, 'items' | 'uploads' | 'remove' | 'dismiss'>; disabled?: boolean }) {
  if (!state.items.length && !state.uploads.length) return null;
  return <ul className="att-chips" aria-label="Attachments">
    {state.items.map(a => <li key={a.id} className="att-chip">
      {isImage(a.type) ? <img className="att-thumb" src={attachmentUrl(kind, id, a.id)} alt="" /> : <FileText size={13} aria-hidden className="att-icon" />}
      <span className="att-name" title={a.name}>{a.name}</span><span className="att-size">{formatBytes(a.size)}</span>
      <button type="button" className="att-remove" aria-label={`Remove ${a.name}`} title="Remove" disabled={disabled} onClick={() => void state.remove(a.id)}><X size={12} /></button>
    </li>)}
    {state.uploads.map(u => <li key={u.key} className={`att-chip${u.error ? ' att-failed' : ' att-uploading'}`} title={u.error}>
      <FileText size={13} aria-hidden className="att-icon" /><span className="att-name">{u.name}</span>
      {u.error ? <span className="att-error">{u.error}</span> : <span className="att-progress" role="progressbar" aria-label={`Uploading ${u.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(u.progress * 100)}><i style={{ width: `${Math.round(u.progress * 100)}%` }} /></span>}
      <span className="att-size">{formatBytes(u.size)}</span>
      <button type="button" className="att-remove" aria-label={u.error ? `Dismiss ${u.name}` : `Cancel ${u.name}`} title={u.error ? 'Dismiss' : 'Cancel'} onClick={() => state.dismiss(u.key)}><X size={12} /></button>
    </li>)}
  </ul>;
}

/** A sent message's attachments in the transcript: a download link each, and a small thumbnail for an image. */
export function MessageAttachments({ value }: { value: Sent | undefined }) {
  if (!value?.files?.length) return null;
  return <ul className="att-chips att-sent" aria-label={`${value.files.length} attachment${value.files.length === 1 ? '' : 's'}`}>
    {value.files.map(f => <li key={f.id} className="att-chip">
      <a href={attachmentUrl(value.kind, value.conversationId, f.id, true)} download={f.name} title={`Download ${f.name}`}>
        {isImage(f.type) ? <img className="att-thumb" src={attachmentUrl(value.kind, value.conversationId, f.id)} alt="" loading="lazy" /> : <FileText size={13} aria-hidden className="att-icon" />}
        <span className="att-name">{f.name}</span><span className="att-size">{formatBytes(f.size)}</span><Download size={12} aria-hidden className="att-icon" />
      </a>
    </li>)}
  </ul>;
}
