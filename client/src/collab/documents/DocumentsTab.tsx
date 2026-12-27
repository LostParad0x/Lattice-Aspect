import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { CircleAlert, FilePlus2, FileText, RotateCcw } from 'lucide-react';
import type { CollabProjectDetail } from '@shared/collab/api';
import type { DocListEntry } from '@shared/collab/doc-live';
import { ApiError } from '../../api';
import { useShared } from '../../queries/shared';
import { StateTag } from '../ProjectsView';
import { docsApi, newDocKey } from './api';
import { docsQueries, refreshDocs } from './data';
import { BridgeCard, ConflictsCard, DraftsCard } from './Held';
import { SYNC_WORDS, accessWords, deviceLabels, docRefusalWords, pathParts, pathProblem } from './words';
import './documents.css';

const DocPane = lazy(() => import('./DocPane'));

/**
 * The Documents tab of a shared project (package 4E): the project's shared documents with who may do what to each, one
 * open in the live editor beside its comments and suggestions, the drafts kept for this person, and the folder bridge with
 * the files it holds and its conflicts. Everything here reads and changes through the service's document routes; the open
 * editor syncs over its own socket. Each part says when it is reading, empty, refused or disconnected, and how to retry.
 */

export interface DocumentsTabProps {
  projectId: string;
  /** The project's detail (members' names for cursors and authors, this device, the attached local project). */
  detail?: CollabProjectDetail;
  /** Through the remote door: reading, comments and suggestions only. */
  door?: boolean;
}

/** Reads nothing until it is on screen in the page (a markup render, as the panel's tests make, shows only its heading). */
export function DocumentsTab(props: DocumentsTabProps) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  if (!mounted) return <section className="sdoc" aria-label="Shared documents"><p className="shp-quiet" role="status">Reading the project’s documents…</p></section>;
  return <Documents {...props} />;
}

function Documents({ projectId, detail, door = false }: DocumentsTabProps) {
  const q = docsQueries(projectId);
  const docs = useShared(q.docs), drafts = useShared(q.drafts), bridge = useShared(q.bridge), conflicts = useShared(q.conflicts);
  const labels = useMemo(() => deviceLabels(detail), [detail]);
  const thisDevice = detail?.devices.find((d) => d.thisDevice)?.deviceId ?? detail?.people?.flatMap((p) => p.devices).find((d) => d.thisDevice)?.deviceId ?? null;
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | null>(null);

  const act = async (what: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(what);
    try { await fn(); if (done) setNotice({ text: done, bad: false }); }
    catch (e) { setNotice({ text: e instanceof ApiError ? docRefusalWords(e.code, e.message) : 'That did not work.', bad: true }); }
    finally { setBusy(null); refreshDocs(projectId); }
  };

  const list = docs.data?.docs ?? [];
  const live = list.filter((d) => d.state !== 'deleted'), deleted = list.filter((d) => d.state === 'deleted');
  const opened = list.find((d) => d.docId === openId && d.state !== 'deleted') ?? null;
  const canCreate = !door && (detail?.memberRole === 'owner' || detail?.memberRole === 'maintainer' || detail?.memberRole === 'contributor');

  return <section className="sdoc" aria-label="Shared documents">
    <header className="sdoc-head">
      <h4><FileText size={13} aria-hidden /> Documents</h4>
      <span className="faint">{docs.data ? `${live.length} shared${deleted.length ? `, ${deleted.length} deleted` : ''}` : ''}</span>
    </header>
    {notice ? <div className={`shp-banner${notice.bad ? ' bad' : ''}`} role={notice.bad ? 'alert' : 'status'}><span className="grow">{notice.text}</span><button className="btn sm ghost" onClick={() => setNotice(null)}>Dismiss</button></div> : null}

    <div className={`sdoc-main${opened ? ' with-pane' : ''}`}>
      <div className="sdoc-list-col">
        <DocList {...{ projectId, docs: live, deleted, error: docs.error, loading: !docs.data && !docs.error, busy, act, openId, canCreate, door }} onOpen={setOpenId} onRetry={() => q.docs.refresh()} />
      </div>
      {opened ? <div className="sdoc-pane-col">
        <Suspense fallback={<p className="faint tiny" role="status">Opening the editor…</p>}>
          <DocPane key={opened.docId} projectId={projectId} entry={opened} labels={labels} thisDevice={thisDevice} onChanged={() => refreshDocs(projectId)} onClose={() => setOpenId(null)} />
        </Suspense>
      </div> : null}
    </div>

    <div className="shp-cols sdoc-held-cols">
      <div className="shp-col">
        <DraftsCard projectId={projectId} drafts={drafts.data?.drafts} error={drafts.error} docs={list} labels={labels} busy={busy} act={act} onRetry={() => q.drafts.refresh()} />
      </div>
      <div className="shp-col">
        <BridgeCard projectId={projectId} bridge={bridge.data} error={bridge.error} localName={detail?.localName ?? null} localAttached={!!detail?.localProjectId} busy={busy} act={act} onRetry={() => q.bridge.refresh()} door={door} />
        {bridge.data?.attached || conflicts.data?.conflicts.length ? <ConflictsCard projectId={projectId} conflicts={conflicts.data?.conflicts} error={conflicts.error} labels={labels} busy={busy} act={act} onRetry={() => q.conflicts.refresh()} door={door} /> : null}
      </div>
    </div>
  </section>;
}

function DocList({ projectId, docs, deleted, error, loading, busy, act, openId, onOpen, onRetry, canCreate, door }: {
  projectId: string; docs: DocListEntry[]; deleted: DocListEntry[]; error: string | undefined; loading: boolean; busy: string | null;
  act: (what: string, fn: () => Promise<unknown>, done?: string) => Promise<void>; openId: string | null; onOpen: (id: string | null) => void; onRetry: () => void; canCreate: boolean; door: boolean;
}) {
  const [create, setCreate] = useState<{ path: string; key: string } | null>(null);
  const [rename, setRename] = useState<{ docId: string; path: string } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [showDeleted, setShowDeleted] = useState(false);
  const createProblem = create ? pathProblem(create.path) : null;
  const renameProblem = rename ? pathProblem(rename.path) : null;

  if (loading) return <p className="shp-quiet" role="status">Reading the project’s documents…</p>;
  if (error && !docs.length && !deleted.length) {
    return <div className="sdoc-empty" role="alert">
      <p className="sy-bad"><CircleAlert size={13} aria-hidden /> The documents could not be read: {error}</p>
      <p className="faint tiny">Nothing was changed. If the project is not open on this PC or the engine is not running, its detail above says so.</p>
      <div className="tl-row"><button className="btn sm" onClick={onRetry}>Read again</button></div>
    </div>;
  }
  return <>
    {error ? <p className="shp-stale" role="status">Showing what was read last: the newest read failed ({error}). It’ll be tried again automatically.</p> : null}
    {canCreate ? (create ? (
      <form className="sdoc-create" onSubmit={(ev) => {
        ev.preventDefault();
        if (createProblem) return;
        const c = create;
        void act('create', () => docsApi.create(projectId, { path: c.path.trim(), requestKey: c.key }).then((r) => { setCreate(null); onOpen(r.docId); }), `“${c.path.trim()}” is shared with the project.`);
      }}>
        <label className="field"><span className="label">New document (a path in the project)</span>
          <input className="input" autoFocus value={create.path} onChange={(e) => setCreate({ ...create, path: e.target.value })} placeholder="notes.md or docs/plan.md" maxLength={1024} aria-invalid={!!createProblem && create.path.length > 0} aria-describedby="sdoc-create-why" />
        </label>
        <p id="sdoc-create-why" className="faint tiny">{create.path ? createProblem ?? 'Everyone in the project can read it. It starts empty.' : 'Everyone in the project can read it. It starts empty.'}</p>
        <div className="tl-row"><button className="btn sm primary" type="submit" disabled={!!busy || !!createProblem}>{busy === 'create' ? 'Sharing…' : 'Share it'}</button><button className="btn sm ghost" type="button" onClick={() => setCreate(null)}>Cancel</button></div>
      </form>
    ) : <div className="tl-row"><button className="btn sm" onClick={() => setCreate({ path: '', key: newDocKey() })}><FilePlus2 size={12} aria-hidden /> New document</button></div>) : null}

    {!docs.length ? <p className="sdoc-empty faint">{door ? 'No shared documents yet.' : canCreate ? 'No shared documents yet. Make one here, or bridge a folder below and its files can be shared as documents.' : 'No shared documents you can see yet.'}</p> : (
      <ul className="sdoc-list" aria-label="Shared documents">
        {docs.map((d) => {
          const p = pathParts(d.path), w = SYNC_WORDS[d.sync];
          return <li key={d.docId} className={d.docId === openId ? 'open' : undefined} aria-current={d.docId === openId ? 'true' : undefined}>
            {rename?.docId === d.docId ? (
              <form className="sdoc-rename" onSubmit={(ev) => { ev.preventDefault(); if (renameProblem) return; const r = rename; void act('rename', () => docsApi.rename(projectId, d.docId, r.path.trim()), 'Renamed. It is the same document.').then(() => setRename(null)); }}>
                <label className="field"><span className="label">New path for {d.path}</span><input className="input" autoFocus value={rename.path} maxLength={1024} onChange={(e) => setRename({ ...rename, path: e.target.value })} aria-invalid={!!renameProblem} /></label>
                {renameProblem ? <p className="faint tiny">{renameProblem}</p> : null}
                <div className="tl-row"><button className="btn sm primary" type="submit" disabled={!!busy || !!renameProblem || rename.path.trim() === d.path}>Rename</button><button className="btn sm ghost" type="button" onClick={() => setRename(null)}>Cancel</button></div>
              </form>
            ) : <>
              <button className="sdoc-row" onClick={() => onOpen(d.docId === openId ? null : d.docId)} aria-label={`${d.path}: ${w.label}. ${d.docId === openId ? 'Close it' : 'Open it'}.`}>
                <span className="sdoc-row-head"><b>{p.name}</b>{p.folder ? <span className="faint"> {p.folder}/</span> : null}<span className="grow" /><StateTag tone={w.tone} label={w.label} /></span>
                <span className="sdoc-row-meta">{accessWords(d)}{d.pending ? ` · ${d.pending} unsent` : ''}</span>
              </button>
              {d.writable && !door ? <div className="sdoc-row-actions">
                <button className="btn sm ghost" onClick={() => setRename({ docId: d.docId, path: d.path })} aria-label={`Rename ${d.path}`}>Rename</button>
                {confirm === d.docId
                  ? <><span className="sdoc-confirm">Delete it for everyone? It can be restored.</span><button className="btn sm danger" disabled={!!busy} onClick={() => void act('delete', () => docsApi.remove(projectId, d.docId), `“${d.path}” was deleted. Restore it below if that was wrong.`).then(() => { setConfirm(null); if (openId === d.docId) onOpen(null); })}>Delete</button><button className="btn sm ghost" onClick={() => setConfirm(null)}>Keep it</button></>
                  : <button className="btn sm ghost" onClick={() => setConfirm(d.docId)} aria-label={`Delete ${d.path}`}>Delete…</button>}
              </div> : null}
            </>}
          </li>;
        })}
      </ul>
    )}
    {deleted.length ? <>
      <button className="btn sm ghost sdoc-deleted-toggle" onClick={() => setShowDeleted(!showDeleted)} aria-expanded={showDeleted}>{showDeleted ? 'Hide' : 'Show'} deleted ({deleted.length})</button>
      {showDeleted ? <ul className="sdoc-list deleted" aria-label="Deleted documents">
        {deleted.map((d) => <li key={d.docId}>
          <div className="sdoc-row static"><span className="sdoc-row-head"><b>{d.path}</b><span className="grow" /><StateTag tone="idle" label="Deleted" /></span><span className="sdoc-row-meta">Kept with its history. Restoring brings it back as it was.</span></div>
          {d.writable && !door ? <div className="sdoc-row-actions"><button className="btn sm" disabled={!!busy} onClick={() => void act('restore', () => docsApi.restore(projectId, d.docId), `“${d.path}” is back.`)}><RotateCcw size={12} aria-hidden /> Restore</button></div> : null}
        </li>)}
      </ul> : null}
    </> : null}
  </>;
}
