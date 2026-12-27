import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ArrowLeft, BookOpen, ClipboardCheck, FileText, FolderCog, Lock, Network, Search, X } from 'lucide-react';
import { api, type VaultNote, type VaultNoteSummary } from '../api';
import { useApp } from '../store';
import { relTime } from '../components/ui';
import { useGlideRef } from '../ui/glide';
import { saysNothingFound } from '../ui/search';
import { EmptyState } from '../components/EmptyState';
import { waitingProposals } from '../components/MemoryProposal';
import { NoVaultOffer, VaultSettings } from '../vault/VaultSettings';
import { dock } from '../workspaces/dock';
import { useGraphs, useProjects } from '../workspaces/hooks';
import type { PanelProps } from './types';

/**
 * Memory: the canonical vault, read-only. Search it, read a note (opened at a cited section when one is given),
 * follow its [[links]] inside the panel, and review memory proposals. This is the owner's canonical memory; the app's
 * own notes are the Notes panel's, and nothing here writes to the vault. "Vault settings" in the header (upgrade plan
 * 2.6) chooses the vault and its layout, and is the first thing the panel offers when there is no vault.
 */
type Params = { path?: string; heading?: string; q?: string; view?: 'notes' | 'review' };

// stamp: the changes to notes the app listed when this was loaded (memoryStamp), so a new or undone change reloads it
let notesCache: { at: number; stamp: string; notes: VaultNoteSummary[]; available: boolean } | undefined;
/** What the app lists as changes to notes, as one string: it differs once a change is proposed, applied or undone. */
export const memoryStamp = (proposals: ReadonlyArray<{ id: string; status: string }> | undefined): string => (proposals ?? []).map((p) => `${p.id}:${p.status}`).join(',');
/** Whether the kept list of notes still stands: under a minute old, and no change to a note listed since. */
export const notesFresh = (cache: { at: number; stamp: string } | undefined, stamp: string, now: number): boolean => !!cache && cache.stamp === stamp && now - cache.at < 60_000;

export default function MemoryPanel({ params, setParams, context, setTitle }: PanelProps<Params>) {
  const [all, setAll] = useState<{ notes: VaultNoteSummary[]; available: boolean } | undefined>(notesCache);
  const [hits, setHits] = useState<Array<{ path: string; title: string; snippet: string; line: number }> | undefined>();
  const [q, setQ] = useState(params.q ?? '');
  // the search's results share one gliding highlight (UI package 3); the open note keeps its own look
  const hitsGlide = useGlideRef({ rows: 'li > button', className: 'g-row' });
  const projects = useProjects();
  const graphs = useGraphs();
  const project = context.projectId ? projects.find((p) => p.id === context.projectId) : undefined;
  const waiting = useApp((s) => waitingProposals(s.ws?.memoryProposals));
  // the list of notes follows the vault: reloaded when a change to a note is listed (an agent's note, an undo) and once a
  // minute while this panel is open (2026-11-12: a note an agent had just made did not appear until the panel was reopened)
  const stamp = useApp((s) => memoryStamp(s.ws?.memoryProposals));
  const [minute, setMinute] = useState(0);
  useEffect(() => {
    // the listed changes themselves come from the service: loaded when this opens and each minute, so the list of notes and
    // the count on Review follow what agents' turns changed
    const load = () => void useApp.getState().refresh().catch(() => undefined);
    load();
    const timer = setInterval(() => { load(); setMinute((n) => n + 1); }, 60_000);
    return () => clearInterval(timer);
  }, []);
  const [settings, setSettings] = useState(false);

  useEffect(() => {
    if (notesFresh(notesCache, stamp, Date.now())) return;
    let alive = true;
    api
      .vaultNotes()
      .then((r) => {
        notesCache = { at: Date.now(), stamp, notes: r.notes, available: r.available };
        if (alive) setAll(notesCache);
      })
      .catch(() => alive && !notesCache && setAll({ notes: [], available: false }));
    return () => {
      alive = false;
    };
  }, [stamp, minute]);

  useEffect(() => {
    const needle = q.trim();
    if (needle.length < 2) {
      setHits(undefined);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      api
        .vaultSearch(needle)
        .then((r) => alive && setHits(r))
        .catch(() => alive && setHits([]));
    }, 180);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q]);

  useEffect(() => setTitle(params.path ? `Memory: ${params.path.split('/').pop()?.replace(/\.md$/i, '')}` : 'Memory'), [params.path, setTitle]);

  const folders = useMemo(() => {
    const by = new Map<string, VaultNoteSummary[]>();
    for (const n of all?.notes ?? []) (by.get(n.folder) ?? by.set(n.folder, []).get(n.folder)!).push(n);
    return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [all]);

  const open = (path: string, heading?: string) => setParams({ path, heading: heading ?? undefined });
  const vaultMap = graphs.find((g) => g.kind === 'markdown-links');

  return (
    <div className={`sw-fill sw-memory${params.path ? ' reading' : ''}`}>
      <header className="sw-ph">
        <BookOpen size={15} aria-hidden />
        <span className="sw-ph-title">Memory</span>
        <span className="sw-badge" title="Your notes folder. Lattice Aspect reads it, and writes a note only when you apply a proposal you approved.">
          <Lock size={10} aria-hidden /> Your notes folder · read-only
        </span>
        <span className="grow" />
        {project?.vaultNotePath ? (
          <button className="btn sm ghost" onClick={() => open(project.vaultNotePath!)} title={`Open ${project.name}'s note`}>
            <FileText size={12} /> {project.name} note
          </button>
        ) : null}
        {vaultMap ? (
          <button className="btn sm ghost" onClick={() => dock.open('graph', { ns: vaultMap.namespace })} title="How your notes link to each other, as a graph">
            <Network size={12} /> Map
          </button>
        ) : null}
        <button className="btn sm ghost" onClick={() => useApp.getState().setModal({ kind: 'memory' })} title={`${waiting ? `${waiting} proposed change${waiting === 1 ? '' : 's'} to your notes.` : 'Review proposed changes to your notes.'} A note is written when you apply a change you approved, or straight away if you chose that in Settings › Changes to your notes. You can undo applied changes here.`}>
          <ClipboardCheck size={12} /> Review{waiting ? <span className="tbp-count">{waiting}</span> : null}
        </button>
        <button className="btn sm ghost" onClick={() => setSettings(true)} title="Which notes folder the app reads, and where projects, decisions, the timeline and the essential notes are in it. Changes apply from the next start.">
          <FolderCog size={12} /> Notes folder settings
        </button>
      </header>
      {settings ? <VaultSettings onClose={() => setSettings(false)} /> : null}
      <div className="sw-memory-body">
        <aside className="sw-memory-list" aria-label="Your notes">
          <label className="sw-search-field">
            <Search size={13} aria-hidden />
            <input
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setParams({ q: e.target.value || undefined });
              }}
              placeholder="Search your notes"
              aria-label="Search your notes"
            />
            {q ? (
              <button aria-label="Clear the search" onClick={() => (setQ(''), setParams({ q: undefined }))}>
                <X size={12} />
              </button>
            ) : null}
          </label>
          {all && !all.available ? <div className="sw-quiet">Your notes folder isn’t set up yet.</div> : null}
          {!all ? <div className="sw-quiet pulse">Reading your notes…</div> : null}
          {hits ? (
            <ul className="sw-memory-hits" role="list" ref={hitsGlide}>
              {hits.length === 0 ? <li className="sw-quiet">{saysNothingFound(q) ? 'No note matches.' : 'Keep typing to search your notes.'}</li> : null}
              {hits.slice(0, 80).map((h) => (
                <li key={`${h.path}:${h.line}`}>
                  <button className={h.path === params.path ? 'on' : undefined} onClick={() => open(h.path)}>
                    <b>{h.title}</b>
                    <span>{h.snippet}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="sw-memory-folders">
              {folders.map(([folder, notes]) => (
                <details key={folder} open={!!params.path?.startsWith(folder) || folders.length < 6}>
                  <summary>{folder || 'Notes folder'}</summary>
                  <ul role="list">
                    {notes.map((n) => (
                      <li key={n.path}>
                        <button className={n.path === params.path ? 'on' : undefined} onClick={() => open(n.path)} title={`${n.path} · changed ${relTime(n.mtime)}`}>
                          {n.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                </details>
              ))}
            </div>
          )}
        </aside>
        <main className="sw-memory-read" aria-label="Note">
          {params.path ? <NoteReader path={params.path} heading={params.heading} notes={all?.notes ?? []} onOpen={open} onBack={() => setParams({ path: undefined, heading: undefined })} /> : all && !all.available ? <NoVaultOffer onOpen={() => setSettings(true)} /> : <EmptyState icon={BookOpen} title="Choose a note, or search your notes" />}
        </main>
      </div>
    </div>
  );
}

/** Rewrites [[Target#Heading|Alias]] into in-panel links. */
function linkify(body: string): string {
  return body.replace(/\[\[([^\]|#\n]+)(#[^\]|\n]+)?(\|[^\]\n]+)?\]\]/g, (_m, target: string, hash?: string, alias?: string) => {
    const label = (alias?.slice(1) ?? target).replace(/[[\]]/g, '');
    return `[${label}](#note:${encodeURIComponent(target.trim())}${hash ? `:${encodeURIComponent(hash.slice(1).trim())}` : ''})`;
  });
}

function NoteReader({ path, heading, notes, onOpen, onBack }: { path: string; heading?: string; notes: VaultNoteSummary[]; onOpen: (p: string, h?: string) => void; onBack: () => void }) {
  const [note, setNote] = useState<VaultNote | undefined>();
  const [err, setErr] = useState<string | undefined>();
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    setNote(undefined);
    setErr(undefined);
    api
      .vaultNote(path)
      .then((n) => alive && setNote(n))
      .catch((e) => alive && setErr((e as Error).message));
    return () => {
      alive = false;
    };
  }, [path]);
  useEffect(() => {
    if (!note) return;
    if (!heading) {
      bodyRef.current?.scrollTo({ top: 0 });
      return;
    }
    const want = heading.trim().toLowerCase();
    const hit = Array.from(bodyRef.current?.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5') ?? []).find((h) => h.textContent?.trim().toLowerCase() === want);
    if (!hit) return;
    hit.classList.add('cited');
    hit.scrollIntoView({ block: 'start' });
  }, [note, heading]);
  const resolve = (target: string): string | undefined => {
    const t = target.toLowerCase().replace(/\.md$/i, '');
    return notes.find((n) => n.path.toLowerCase().replace(/\.md$/i, '') === t)?.path ?? notes.find((n) => n.title.toLowerCase() === t || n.path.toLowerCase().replace(/\.md$/i, '').endsWith(`/${t}`))?.path;
  };
  const body = useMemo(() => (note ? linkify(note.body) : ''), [note]);
  return (
    <div className="sw-note">
      <div className="sw-note-head">
        <button className="btn sm ghost icon sw-note-back" onClick={onBack} aria-label="Back to the list">
          <ArrowLeft size={13} />
        </button>
        <span className="mono tiny faint truncate" title={path}>
          {path}
        </span>
        {note ? <span className="tiny faint">changed {relTime(note.mtime)}</span> : null}
      </div>
      {err ? <div className="sw-quiet err">{err}</div> : null}
      {!note && !err ? <div className="sw-quiet pulse">Opening the note…</div> : null}
      {note ? (
        <div className="sw-note-body md note-body" ref={bodyRef}>
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: ({ href, children }) => {
                const h = href ?? '';
                if (h.startsWith('#note:')) {
                  const [, target = '', head] = h.split(':');
                  const resolved = resolve(decodeURIComponent(target));
                  return resolved ? (
                    <a href="#" className="md-wikilink" onClick={(e) => (e.preventDefault(), onOpen(resolved, head ? decodeURIComponent(head) : undefined))}>
                      {children}
                    </a>
                  ) : (
                    <span className="md-wikilink missing" title="No note with that name in your notes folder">
                      {children}
                    </span>
                  );
                }
                if (/^https?:\/\//i.test(h))
                  return (
                    <a href={h} onClick={(e) => (e.preventDefault(), dock.open('browser', { url: h, trusted: true }, { another: true }))} title={`${h}\nOpens in an isolated Browser panel`}>
                      {children}
                    </a>
                  );
                return <span className="md-link-inert">{children}</span>;
              },
              img: ({ alt }) => <span className="md-img-inert">[{alt || 'image'}]</span>,
            }}
          >
            {body}
          </ReactMarkdown>
        </div>
      ) : null}
    </div>
  );
}
