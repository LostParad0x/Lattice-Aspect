import { draftWrite, onQuitSave } from '../workspaces/save-on-quit';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AlertTriangle, ArrowLeft, Eye, History, PencilLine, Pin, PinOff, Plus, Search, StickyNote, Tag, Trash2, X } from 'lucide-react';
import type { PanelProps } from './types';
import { wsApi, type AppNote, type AppNoteSummary } from '../workspaces/api';
import { dock } from '../workspaces/dock';
import { setUnsaved } from '../workspaces/unsaved';
import { useLiveProjects } from '../workspaces/hooks';
import { useApp } from '../store';
import { relTime } from '../components/ui';
import { useGlideRef } from '../ui/glide';
import { saysNothingFound } from '../ui/search';
import { announce, onChange } from './bus';

/**
 * Notes: lightweight notes kept by Agentic OS (data/notes), apart from the vault. They are never memory or agent
 * instructions by themselves. Edits save themselves shortly after typing, against the revision they started from,
 * so another window's newer edit is never overwritten without a choice.
 */

type Scope = 'project' | 'all';

export default function NotesPanel({ params, setParams, context, visible, panelId }: PanelProps) {
  const noteId = typeof params.noteId === 'string' ? params.noteId : undefined;
  const q = typeof params.q === 'string' ? params.q : '';
  const tag = typeof params.tag === 'string' ? params.tag : undefined;
  const [scope, setScope] = useState<Scope>(context.projectId ? 'project' : 'all');
  const [query, setQuery] = useState(q);
  const [list, setList] = useState<{ notes: AppNoteSummary[]; tags: Array<{ tag: string; count: number }> }>();
  const [error, setError] = useState<string>();
  const projects = useLiveProjects();
  const toast = useApp((s) => s.toast);
  const effectiveScope: Scope = context.projectId ? scope : 'all';
  // the list's notes share one gliding highlight (UI package 3); the open note keeps its own look
  const notesGlide = useGlideRef({ rows: '.nt-item', className: 'g-row' });

  useEffect(() => {
    if (!context.projectId) setScope('all');
  }, [context.projectId]);

  const load = useCallback(async () => {
    try {
      const r = await wsApi.notes({ q: query.trim() || undefined, tag, projectId: effectiveScope === 'project' ? context.projectId : undefined });
      setList(r);
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [query, tag, effectiveScope, context.projectId]);

  useEffect(() => {
    const t = window.setTimeout(() => void load(), query ? 200 : 0);
    return () => window.clearTimeout(t);
  }, [load, query]);
  useEffect(() => onChange('notes', () => void load()), [load]);
  useEffect(() => {
    if (!visible) return;
    const t = window.setInterval(() => document.visibilityState === 'visible' && void load(), 15_000);
    return () => window.clearInterval(t);
  }, [visible, load]);
  // the search is kept with the panel (so a reopened Notes panel searches the same)
  useEffect(() => {
    const t = window.setTimeout(() => setParams({ q: query.trim() || undefined }), 600);
    return () => window.clearTimeout(t);
  }, [query, setParams]);

  const create = async () => {
    try {
      const n = await wsApi.createNote({ title: '', body: '', projectId: effectiveScope === 'project' ? (context.projectId ?? null) : null, ...(tag ? { tags: [tag] } : {}) });
      announce('notes', panelId);
      setParams({ noteId: n.id });
    } catch (err) {
      toast((err as Error).message, 'danger');
    }
  };

  const projectName = (id: string | null) => (id ? (projects.find((p) => p.id === id)?.name ?? 'Unknown project') : undefined);
  // UI package 3: a typed query says "nothing matches" only from three letters; a tag alone always may
  const noMatch = tag || saysNothingFound(query) ? 'No notes match.' : 'Keep typing to search the notes.';
  return (
    <div className={`sw-fill sw-notes${noteId ? ' has-note' : ''}`}>
      <div className="nt-wrap">
        <aside className="nt-list" aria-label="Notes">
          <div className="nt-tools">
            <div className="sw-search-field">
              <Search size={13} aria-hidden />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search notes" aria-label="Search notes" onKeyDown={(e) => e.key === 'Escape' && setQuery('')} />
              {query ? (
                <button onClick={() => setQuery('')} aria-label="Clear the search">
                  <X size={12} />
                </button>
              ) : null}
            </div>
            <button className="btn sm primary" onClick={() => void create()} title="New note">
              <Plus size={12} /> New
            </button>
          </div>
          {context.projectId ? (
            <div className="nt-scope" role="radiogroup" aria-label="Which notes">
              <button role="radio" aria-checked={effectiveScope === 'project'} className={effectiveScope === 'project' ? 'on' : ''} onClick={() => setScope('project')}>
                {projectName(context.projectId) ?? 'This project'}
              </button>
              <button role="radio" aria-checked={effectiveScope === 'all'} className={effectiveScope === 'all' ? 'on' : ''} onClick={() => setScope('all')}>
                All notes
              </button>
            </div>
          ) : null}
          {list?.tags.length ? (
            <div className="nt-tags" aria-label="Tags">
              {list.tags.slice(0, 16).map((t) => (
                <button key={t.tag} className={`nt-tag${tag === t.tag ? ' on' : ''}`} onClick={() => setParams({ tag: tag === t.tag ? undefined : t.tag })} aria-pressed={tag === t.tag}>
                  #{t.tag} <span className="faint">{t.count}</span>
                </button>
              ))}
            </div>
          ) : null}
          <div className="tl-scroll" role="listbox" aria-label="Notes list" ref={notesGlide}>
            {error ? <p className="sw-quiet err">{error}</p> : null}
            {list && !list.notes.length ? <p className="tl-empty">{query || tag ? noMatch : effectiveScope === 'project' ? 'No notes for this project yet.' : 'No notes yet. Notes are yours: quick thoughts, links, checklists of ideas.'}</p> : null}
            {list?.notes.map((n) => (
              <button key={n.id} role="option" aria-selected={n.id === noteId} className={`nt-item${n.id === noteId ? ' sel' : ''}`} onClick={() => setParams({ noteId: n.id })}>
                <span className="nt-item-title">
                  {n.pinned ? <Pin size={11} aria-label="Pinned" /> : null}
                  {n.title || <span className="faint">Untitled</span>}
                </span>
                {n.snippet ? <span className="nt-item-snip">{n.snippet}</span> : null}
                <span className="nt-item-meta faint">
                  {relTime(n.updatedAt)}
                  {effectiveScope === 'all' && n.projectId ? ` · ${projectName(n.projectId)}` : ''}
                  {n.tags.length ? ` · ${n.tags.map((t) => `#${t}`).join(' ')}` : ''}
                </span>
              </button>
            ))}
          </div>
        </aside>
        <section className="nt-pane">
          {noteId ? (
            <NoteEditor key={noteId} id={noteId} panelId={panelId} projects={projects} onClose={() => setParams({ noteId: undefined })} />
          ) : (
            <div className="sw-panel-unavailable nt-none">
              <StickyNote size={20} aria-hidden />
              <p>Choose a note, or start a new one. Notes stay in Lattice Aspect and aren’t added to your notes folder.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

interface Local {
  title: string;
  body: string;
  tags: string[];
  pinned: boolean;
  projectId: string | null;
}
const localOf = (n: AppNote): Local => ({ title: n.title, body: n.body, tags: n.tags, pinned: n.pinned, projectId: n.projectId });
const same = (a: Local, b: Local) => a.title === b.title && a.body === b.body && a.pinned === b.pinned && a.projectId === b.projectId && a.tags.join('\u0000') === b.tags.join('\u0000');

function NoteEditor({ id, panelId, projects, onClose }: { id: string; panelId: string; projects: Array<{ id: string; name: string }>; onClose: () => void }) {
  const ask = useApp((s) => s.ask);
  const toast = useApp((s) => s.toast);
  const [note, setNote] = useState<AppNote>();
  const [local, setLocal] = useState<Local>();
  const [missing, setMissing] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [conflict, setConflict] = useState<AppNote>();
  const [recovered, setRecovered] = useState<string>();
  const [mode, setMode] = useState<'edit' | 'preview'>('edit');
  const [tagDraft, setTagDraft] = useState('');
  const rootEl = useRef<HTMLDivElement>(null);
  const noteRef = useRef(note);
  noteRef.current = note;
  const localRef = useRef(local);
  localRef.current = local;
  const savingRef = useRef<Promise<boolean> | undefined>(undefined);
  const timer = useRef(0);
  const draftKey = `note:${id}`;
  const dirty = !!note && !!local && !same(localOf(note), local);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const n = await wsApi.note(id);
        if (!live) return;
        setNote(n);
        // unsaved text from before (a save that never reached the service) comes back, marked
        const d = await wsApi.draft(draftKey).catch(() => undefined);
        if (!live) return;
        if (d && 'text' in d && (d.text !== n.body || (typeof d.meta?.title === 'string' && d.meta.title !== n.title))) {
          setLocal({ ...localOf(n), body: d.text, title: typeof d.meta?.title === 'string' ? d.meta.title : n.title });
          setRecovered(d.updatedAt);
        } else setLocal(localOf(n));
      } catch (err) {
        if (live) setMissing((err as { status?: number }).status === 404 ? 'This note was deleted.' : (err as Error).message);
      }
    })();
    return () => {
      live = false;
    };
  }, [id, draftKey]);

  const save = useCallback(async (): Promise<boolean> => {
    window.clearTimeout(timer.current);
    timer.current = 0;
    // An edit can arrive while the preceding revision is saving. Wait for its new base
    // before saving again, including when Quit fires between keystrokes and the timer.
    while (savingRef.current) if (!await savingRef.current) return false;
    const n = noteRef.current;
    const l = localRef.current;
    if (!n || !l) return false;
    if (same(localOf(n), l)) return true;
    setSaving(true);
    const write = async () => {
      try {
        const next = await wsApi.updateNote(id, n.revision, { title: l.title, body: l.body, tags: l.tags, pinned: l.pinned, projectId: l.projectId });
        noteRef.current = next;
        setNote(next);
        setSaveError(undefined);
        setRecovered(undefined);
        await draftWrite(draftKey, () => wsApi.removeDraft(draftKey));
        announce('notes', panelId);
        // typing during the save is saved next
        if (localRef.current && !same(localOf(next), localRef.current)) timer.current = window.setTimeout(() => void save(), 400);
        return true;
      } catch (err) {
        const e = err as { status?: number; message?: string; payload?: { current?: AppNote } };
        if (e.status === 409 && e.payload?.current) setConflict(e.payload.current);
        else setSaveError(e.message ?? 'The note could not be saved.');
        // kept so it survives a restart until it is saved
        const latest = localRef.current ?? l;
        await draftWrite(draftKey, () => wsApi.putDraft(draftKey, 'note', latest.body, { title: latest.title.slice(0, 200) }));
        return false;
      }
    };
    savingRef.current = write();
    try { return await savingRef.current; }
    finally { savingRef.current = undefined; setSaving(false); }
  }, [id, draftKey, panelId]);

  const edit = (patch: Partial<Local>) => {
    if (!localRef.current) return;
    localRef.current = { ...localRef.current, ...patch };
    setLocal(localRef.current);
    if (conflict) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void save(), 700);
  };

  useEffect(() => setUnsaved(panelId, dirty), [panelId, dirty]);
  useEffect(() => () => setUnsaved(panelId, false), [panelId]);
  useEffect(() => onQuitSave(async () => {
    if (conflict) {
      const l = localRef.current;
      if (l) await draftWrite(draftKey, () => wsApi.putDraft(draftKey, 'note', l.body, { title: l.title.slice(0, 200) }));
    } else if (timer.current || savingRef.current) await save();
  }), [conflict, draftKey, save]);
  // the window going away saves what was typed (and keeps a draft in case the save does not arrive)
  useEffect(() => {
    const flush = () => {
      const n = noteRef.current;
      const l = localRef.current;
      if (!n || !l || same(localOf(n), l)) return;
      void draftWrite(draftKey, () => wsApi.putDraft(draftKey, 'note', l.body, { title: l.title.slice(0, 200) }));
      void save();
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [draftKey, save]);
  useEffect(
    () =>
      dock.registerGuard(panelId, async () => {
        const n = noteRef.current;
        const l = localRef.current;
        if (!n || !l || same(localOf(n), l)) return true;
        if (!conflict && (await save())) return true;
        const r = await ask({ title: 'This note has unsaved changes', message: conflict ? 'It was changed in another window too. Keep your text as a draft to sort out later, or discard it.' : 'It could not be saved just now. Keep your text as a draft, or discard it.', choices: [{ id: 'keep', label: 'Keep as draft', primary: true }, { id: 'discard', label: 'Discard', danger: true }], doc: rootEl.current?.ownerDocument });
        if (!r.ok) return false;
        if (r.choice === 'keep') await wsApi.putDraft(draftKey, 'note', l.body, { title: l.title.slice(0, 200) }).catch(() => undefined);
        else await wsApi.removeDraft(draftKey).catch(() => undefined);
        return true;
      }),
    [panelId, conflict, save, ask, draftKey],
  );

  const resolve = async (keepMine: boolean) => {
    if (!conflict) return;
    if (keepMine) {
      setNote(conflict);
      noteRef.current = conflict;
      setConflict(undefined);
      await save();
    } else {
      setNote(conflict);
      setLocal(localOf(conflict));
      setConflict(undefined);
      void wsApi.removeDraft(draftKey).catch(() => undefined);
    }
  };

  const remove = async () => {
    const n = noteRef.current;
    if (!n) return;
    const r = await ask({ title: `Delete “${n.title || 'Untitled'}”?`, message: 'The note is removed from Lattice Aspect. This cannot be undone.', confirmLabel: 'Delete note', danger: true, doc: rootEl.current?.ownerDocument });
    if (!r.ok) return;
    try {
      await wsApi.deleteNote(id, n.revision);
      void wsApi.removeDraft(draftKey).catch(() => undefined);
      setNote(undefined);
      setLocal(undefined);
      announce('notes', panelId);
      onClose();
    } catch (err) {
      const e = err as { status?: number; payload?: { current?: AppNote } };
      if (e.status === 409 && e.payload?.current) {
        setConflict(e.payload.current);
        toast('The note changed in another window, so it was not deleted.', 'warn');
      } else toast((err as Error).message, 'danger');
    }
  };

  const addTag = (raw: string) => {
    const t = raw.replace(/^#/, '').trim().toLowerCase();
    if (!t || !local || local.tags.includes(t) || local.tags.length >= 20) return;
    edit({ tags: [...local.tags, t.slice(0, 40)] });
    setTagDraft('');
  };

  const status = conflict ? 'Changed elsewhere' : saving ? 'Saving…' : saveError ? 'Not saved' : dirty ? 'Editing' : 'Saved';
  const words = useMemo(() => (local?.body.trim() ? local.body.trim().split(/\s+/).length : 0), [local?.body]);

  if (missing)
    return (
      <div className="sw-panel-unavailable">
        <p>{missing}</p>
        <button className="btn sm" onClick={onClose}>
          Back to the list
        </button>
      </div>
    );
  if (!note || !local) return <div className="sw-panel-loading pulse">Opening the note…</div>;
  return (
    <div className="nt-edit" ref={rootEl}>
      <div className="nt-edit-head">
        <button className="sw-icon-btn nt-back" onClick={onClose} aria-label="Back to the list" title="Back to the list">
          <ArrowLeft size={14} />
        </button>
        <input className="nt-title" value={local.title} onChange={(e) => edit({ title: e.target.value.slice(0, 200) })} placeholder="Untitled" aria-label="Note title" />
        <span className={`sw-badge nt-state${dirty || saveError || conflict ? ' warn' : ''}`} role="status">
          {status}
        </span>
        <button className={`sw-icon-btn${local.pinned ? ' on' : ''}`} onClick={() => edit({ pinned: !local.pinned })} aria-pressed={local.pinned} title={local.pinned ? 'Unpin' : 'Pin to the top'} aria-label="Pin note">
          {local.pinned ? <PinOff size={13} /> : <Pin size={13} />}
        </button>
        <div className="ed-views" role="radiogroup" aria-label="Note view">
          <button role="radio" aria-checked={mode === 'edit'} className={`sw-icon-btn${mode === 'edit' ? ' on' : ''}`} onClick={() => setMode('edit')} title="Edit" aria-label="Edit">
            <PencilLine size={13} />
          </button>
          <button role="radio" aria-checked={mode === 'preview'} className={`sw-icon-btn${mode === 'preview' ? ' on' : ''}`} onClick={() => setMode('preview')} title="Preview" aria-label="Preview">
            <Eye size={13} />
          </button>
        </div>
        <button className="sw-icon-btn" onClick={() => void remove()} title="Delete note" aria-label="Delete note">
          <Trash2 size={13} />
        </button>
      </div>
      {conflict ? (
        <div className="sw-banner warn ed-banner" role="alert">
          <AlertTriangle size={13} aria-hidden />
          <span className="grow">This note was changed in another window ({relTime(conflict.updatedAt)}). Your text is kept here.</span>
          <button className="btn sm ghost" onClick={() => void resolve(false)}>
            Use theirs
          </button>
          <button className="btn sm" onClick={() => void resolve(true)}>
            Keep mine
          </button>
        </div>
      ) : null}
      {saveError && !conflict ? (
        <div className="sw-banner warn ed-banner" role="alert">
          <AlertTriangle size={13} aria-hidden />
          <span className="grow">{saveError} Your text is kept as a draft.</span>
          <button className="btn sm" onClick={() => void save()}>
            Try again
          </button>
        </div>
      ) : null}
      {recovered && !conflict ? (
        <div className="sw-banner ed-banner" role="status">
          <History size={13} aria-hidden />
          <span className="grow">Recovered unsaved text from {relTime(recovered)}.</span>
          <button
            className="btn sm ghost"
            onClick={() => {
              setLocal(localOf(note));
              setRecovered(undefined);
              void wsApi.removeDraft(draftKey).catch(() => undefined);
            }}
          >
            Discard it
          </button>
          <button className="btn sm" onClick={() => void save()}>
            Save it
          </button>
        </div>
      ) : null}
      <div className="nt-meta">
        <Tag size={12} aria-hidden className="faint" />
        {local.tags.map((t) => (
          <span key={t} className="nt-chip">
            #{t}
            <button onClick={() => edit({ tags: local.tags.filter((x) => x !== t) })} aria-label={`Remove tag ${t}`}>
              <X size={10} />
            </button>
          </span>
        ))}
        <input
          className="nt-tag-input"
          value={tagDraft}
          onChange={(e) => {
            const v = e.target.value;
            if (/[,\s]$/.test(v)) addTag(v.slice(0, -1));
            else setTagDraft(v);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addTag(tagDraft);
            } else if (e.key === 'Backspace' && !tagDraft && local.tags.length) edit({ tags: local.tags.slice(0, -1) });
          }}
          onBlur={() => tagDraft && addTag(tagDraft)}
          placeholder={local.tags.length ? '' : 'Add tags'}
          aria-label="Add a tag"
        />
        <span className="grow" />
        <select className="select nt-project" value={local.projectId ?? ''} onChange={(e) => edit({ projectId: e.target.value || null })} aria-label="Project">
          <option value="">No project</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      {mode === 'edit' ? (
        <textarea
          className="nt-body"
          value={local.body}
          onChange={(e) => edit({ body: e.target.value })}
          placeholder="Write here. Markdown works: # headings, - lists, [links](https://…), `code`."
          aria-label="Note text"
          spellCheck
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
              e.preventDefault();
              void save();
            }
          }}
        />
      ) : (
        <div className="nt-preview md" tabIndex={0} aria-label="Note preview">
          {local.body.trim() ? (
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                a: ({ href, children }) =>
                  href && /^https?:\/\//i.test(href) ? (
                    <a href={href} onClick={(e) => (e.preventDefault(), dock.open('browser', { url: href, trusted: true }, { another: true, from: panelId }))} title={`${href}\nOpens in an isolated Browser panel`}>
                      {children}
                    </a>
                  ) : (
                    <span className="md-link-inert">{children}</span>
                  ),
                img: ({ alt }) => <span className="md-img-inert">[{alt || 'image'}]</span>,
              }}
            >
              {local.body}
            </ReactMarkdown>
          ) : (
            <p className="faint">Nothing written yet.</p>
          )}
        </div>
      )}
      <div className="ed-status">
        <span>
          {words} word{words === 1 ? '' : 's'}
        </span>
        <span>Edited {relTime(note.updatedAt)}</span>
        <span className="grow" />
        <span>Saves as you type</span>
      </div>
    </div>
  );
}
