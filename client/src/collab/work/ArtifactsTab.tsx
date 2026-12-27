import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Download, FilePlus2, Lock, MessageSquare, Package, Unlock, Upload, X } from 'lucide-react';
import { ARTIFACT_LIMITS, artifactPathProblem, type ArtifactSummary, type ArtifactVersionView, type ArtifactView, type TransferView } from '@shared/collab/artifacts';
import { EmptyState, Modal } from '../../components/ui';
import { useShared } from '../../queries/shared';
import { newRequestKey } from '../api';
import { StateTag } from '../ProjectsView';
import { ActorLabel, Outcome, PersonLabel, ProjectBanners, ReadState, actorWords, dateWords, readRefusal, refreshProject, refusalOf, roleCannot, useAction, useMe, type Me, type Refusal } from '../knowledge/common';
import { roomQuery, scopeLabel, scopesOf } from '../knowledge/data';
import { ConflictBox, ScopeField } from '../knowledge/KnowledgeTab';
import { workApi } from './api';
import { artifactQuery, artifactsQuery, commentsQuery, projectEvidenceQuery } from './data';
import { EvidenceList } from './Evidence';
import { FilePicker } from './FilePicker';
import {
  ARTIFACT_KIND_WORDS, AVAILABILITY_WORDS, RESERVE_CHOICES, TRANSFER_WORDS, VERSION_STATE_WORDS, bytesWords, hashWords, progressWords, reservationWords, siblingsOf, transferCodeWords,
} from './words';
import '../knowledge/collab-tabs.css';

/**
 * The shared project's Artifacts tab (package P1; BRIEF 8.3): binary and other files kept as artifacts, each with its
 * current version and any sibling proposals beside it, every version immutable with its author and device, a new version
 * from the file in this PC's folder (on the PC only), editing reservations that lapse, comments, and fetching a version's
 * bytes on demand with progress, resuming and cancelling. A version that is missing, fetched on demand or damaged is said
 * in words, each differently.
 */

/** Through the remote door a page is not on the PC: files are read and installed only in Lattice Aspect on the PC. */
const onThisPc = () => typeof location === 'undefined' || ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);

export function ArtifactsTab({ projectId }: { projectId: string }) {
  const me = useMe(projectId);
  const { data, error } = useShared(artifactsQuery(projectId));
  const room = useShared(roomQuery(projectId)).data;
  const scopes = useMemo(() => scopesOf(room), [room]);
  const [selected, setSelected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const list = data?.artifacts ?? [];
  const pick = selected && list.some((a) => a.artifactId === selected) ? selected : list[0]?.artifactId ?? null;
  const pc = onThisPc(), folder = me.detail?.localProjectId ?? null;
  return <section className="ckt" aria-label="Artifacts">
    <header className="ckt-head">
      <Package size={15} aria-hidden />
      <h3>Artifacts</h3>
      {data ? <span className="faint tiny">{data.total} in the project</span> : null}
      <span className="grow" />
      {!me.can('edit') ? <span className="faint tiny">{roleCannot(me.role, 'add files')}</span>
        : !pc ? <span className="faint tiny">Files are added in Lattice Aspect on the PC.</span>
          : !folder ? <span className="faint tiny">Attach a local folder to add files.</span>
            : <button className="btn sm primary" onClick={() => setAdding(true)}><FilePlus2 size={12} aria-hidden /> Add a file…</button>}
    </header>
    <div className="ckt-body">
      <ProjectBanners me={me} partial={room?.history === 'partial'} />
      <div className="ckt-split">
        <div className="ckt-list-col">
          <ReadState what="the artifacts" loading={!data && !error} error={!data ? readRefusal(error) ?? error ?? null : null} onRetry={() => artifactsQuery(projectId).refresh()}>
            {data ? <ArtifactList artifacts={list} me={me} selected={pick} onSelect={setSelected} /> : null}
            {data?.next ? <p className="faint tiny">The first 100 artifacts are listed.</p> : null}
            {data && error ? <p className="ckt-stale" role="status">Showing what was read last: {error}</p> : null}
          </ReadState>
        </div>
        <div className="ckt-detail-col">
          {pick ? <ArtifactLoader key={pick} projectId={projectId} artifactId={pick} me={me} scopes={scopes} pc={pc} /> : null}
        </div>
      </div>
    </div>
    {adding && folder ? <AddArtifactDialog projectId={projectId} localProjectId={folder} scopes={scopes} onClose={() => setAdding(false)} /> : null}
  </section>;
}

export function ArtifactList({ artifacts, me, selected, onSelect }: { artifacts: readonly ArtifactSummary[]; me: Pick<Me, 'people'>; selected: string | null; onSelect: (id: string) => void }) {
  if (!artifacts.length) return <EmptyState title="No artifacts yet">A binary or other file kept in the project, such as an image, a model or a build output, becomes an artifact: every version is kept with who made it, and two people replacing it at once both keep their version.</EmptyState>;
  return <ul className="ckt-list" aria-label="Artifacts">
    {artifacts.map((a) => {
      const av = AVAILABILITY_WORDS[a.head.availability];
      const res = reservationWords(a.reservation);
      return <li key={a.artifactId}>
        <button className={`ckt-row${a.artifactId === selected ? ' on' : ''}`} aria-current={a.artifactId === selected ? 'true' : undefined} onClick={() => onSelect(a.artifactId)}>
          <span className="ckt-row-head"><b>{a.name}</b><span className="grow" /><StateTag tone={av.tone} label={av.label} /></span>
          <span className="ckt-row-meta"><code className="ckt-clip">{a.path}</code><span>{bytesWords(a.head.length)}</span><span>{actorWords(a.head.author, me.people)}</span></span>
          {a.proposals || (res && !res.lapsed) || a.comments ? <span className="ckt-row-marks">
            {a.proposals ? <StateTag tone="busy" label={`${a.proposals} proposal${a.proposals === 1 ? '' : 's'} waiting`} /> : null}
            {res && !res.lapsed ? <span className="ckt-mark"><Lock size={11} aria-hidden /> {a.reservation!.mine ? 'Reserved by you' : 'Reserved'}</span> : null}
            {a.comments ? <span className="ckt-mark"><MessageSquare size={11} aria-hidden /> {a.comments}</span> : null}
          </span> : null}
        </button>
      </li>;
    })}
  </ul>;
}

function ArtifactLoader({ projectId, artifactId, me, scopes, pc }: { projectId: string; artifactId: string; me: Me; scopes: Scopes; pc: boolean }) {
  const { data, error } = useShared(artifactQuery(projectId, artifactId));
  if (!data) return <ReadState what="the artifact" loading={!error} error={error ? readRefusal(error) ?? error : null} onRetry={() => artifactQuery(projectId, artifactId).refresh()} />;
  return <ArtifactDetail projectId={projectId} artifact={data} me={me} scopeText={scopeLabel(scopes, data.scopeId)} pc={pc} />;
}
type Scopes = ReadonlyArray<{ id: string; label: string; restricted: boolean }>;

export function ArtifactDetail({ projectId, artifact: given, me, scopeText, pc }: { projectId: string; artifact: ArtifactView; me: Me; scopeText: string; pc: boolean }) {
  const [conflictNow, setConflictNow] = useState<ArtifactView | null>(null);
  const a = given;
  const head = a.versions.find((v) => v.versionId === a.headId);
  const siblings = siblingsOf(a.versions, a.headId);
  const others = a.versions.filter((v) => v.versionId !== a.headId && !siblings.includes(v));
  const evidence = useShared(projectEvidenceQuery(projectId)).data;
  const mine = (evidence?.evidence ?? []).filter((ev) => ev.outputs.some((o) => o.artifactId === a.artifactId));
  const names = useMemo(() => new Map([[a.artifactId, a.name]]), [a.artifactId, a.name]);
  return <div className="ckt-detail">
    <div className="ckt-main">
      <article className="ckt-card" aria-label={`Artifact ${a.name}`}>
        <h4 className="ckt-title">{a.name}</h4>
        <p className="ckt-marks"><code className="ckt-break">{a.path}</code><span className="faint">{ARTIFACT_KIND_WORDS[a.kind]} · {scopeText}</span></p>
        <p className="faint tiny">Added by {actorWords(a.createdBy, me.people)} · every version is kept and never changed. The path is the same on every member’s PC, inside their own folder for the project.</p>
        {conflictNow ? <ConflictBox what="artifact" current={<p>The current version is now one made by {actorWords(conflictNow.versions.find((v) => v.versionId === conflictNow.headId)?.author ?? conflictNow.createdBy, me.people)}, or someone reserved it. The versions below are read again. Choose again from them.</p>} onRedo={() => { setConflictNow(null); artifactQuery(projectId, a.artifactId).refresh(); }} /> : null}
      </article>
      {head ? <section className="ckt-card" aria-label="Current version"><h4>Current version</h4><VersionRow projectId={projectId} artifact={a} v={head} me={me} pc={pc} onConflict={setConflictNow} /></section> : null}
      {siblings.length ? <section className="ckt-card" aria-label="Proposals beside it">
        <h4>{`Proposals beside it · ${siblings.length}`}</h4>
        <p className="faint tiny">Made at the same time as the current version or on it, and kept: nobody’s work is replaced. Someone who may edit can make one the current version.</p>
        <ul className="ckt-versions-list">{siblings.map((v) => <li key={v.versionId}><VersionRow projectId={projectId} artifact={a} v={v} me={me} pc={pc} onConflict={setConflictNow} /></li>)}</ul>
      </section> : null}
      {others.length ? <section className="ckt-card" aria-label="Earlier versions">
        <h4>{`Earlier versions · ${others.length}`}</h4>
        <ul className="ckt-versions-list">{others.map((v) => <li key={v.versionId}><VersionRow projectId={projectId} artifact={a} v={v} me={me} pc={pc} onConflict={setConflictNow} /></li>)}</ul>
      </section> : null}
    </div>
    <aside className="ckt-side">
      <Reservation projectId={projectId} artifact={a} me={me} />
      {pc && me.can('suggest') && me.detail?.localProjectId ? <NewVersion projectId={projectId} artifact={a} me={me} /> : null}
      <Comments projectId={projectId} artifact={a} me={me} />
      <section className="ckt-card" aria-label="Evidence">
        <h4>Evidence</h4>
        {!evidence ? <p className="ckt-quiet" role="status">Reading evidence…</p> : <EvidenceList evidence={mine} people={me.people} artifactNames={names} empty="No evidence names a version of this artifact as its output." />}
        {evidence?.partial ? <p className="faint tiny">Only the project’s first 300 evidence records were looked through.</p> : null}
      </section>
    </aside>
  </div>;
}

/** One version: its state, size, hash, author and device, where its bytes stand here, and what can be done with it. */
export function VersionRow({ projectId, artifact: a, v, me, pc, onConflict }: { projectId: string; artifact: ArtifactView; v: ArtifactVersionView; me: Me; pc: boolean; onConflict: (now: ArtifactView) => void }) {
  const st = VERSION_STATE_WORDS[v.state];
  const av = AVAILABILITY_WORDS[v.availability];
  const act = useAction();
  const [replaceAsk, setReplaceAsk] = useState(false);
  const [preview, setPreview] = useState(false);
  const fetcher = useFetcher(projectId, a.artifactId, v.versionId);
  const accept = async () => {
    const r = await act.run('accept', () => workApi.accept(projectId, a.artifactId, v.versionId, a.revision, newRequestKey()), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; });
    if (!r) refreshProject(projectId);
  };
  const install = (replace: boolean) => act.run('install', () => workApi.install(projectId, a.artifactId, v.versionId, replace), (r) => ({ kind: 'done', durability: 'accepted', note: `Put in your folder at ${r.path}${r.replaced ? ', replacing the file that was there' : ''}.` }));
  const refused = act.outcome?.kind === 'refused' ? act.outcome.refusal : null;
  useEffect(() => {
    if (refused?.code === 'LOCAL_CHANGES') setReplaceAsk(true);
    if (refused?.code === 'CONFLICT' && refused.current) onConflict(refused.current as ArtifactView);
  }, [refused, onConflict]);
  const t = fetcher.transfer;
  const receiving = t?.state === 'running' || t?.state === 'waiting' || v.availability === 'fetching' || v.availability === 'queued';
  const canFetch = !receiving && (v.availability === 'on-demand' || v.availability === 'missing' || v.availability === 'corrupt' || t?.state === 'cancelled' || t?.state === 'failed');
  const image = /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(v.mediaType);
  return <div className="ckt-version">
    <p className="ckt-version-head">
      <StateTag tone={st.tone} label={st.label} />
      <StateTag tone={av.tone} label={av.label} />
      <span className="faint">{bytesWords(v.length)} · {v.mediaType} · <code title={v.hash}>{hashWords(v.hash)}</code></span>
    </p>
    {v.note ? <p className="ckt-version-note">{v.note}</p> : null}
    <p className="ckt-version-who"><span className="faint">By</span> <ActorLabel actor={v.author} people={me.people} device /><span className="faint">· {dateWords(v.at)}</span>{v.acceptedBy ? <><span className="faint">· made current by</span> <PersonLabel personId={v.acceptedBy} people={me.people} /></> : null}</p>
    {v.availability !== 'available' ? <p className="faint tiny">{av.about}</p> : null}
    {t && (t.state === 'running' || t.state === 'waiting' || t.state === 'failed') ? <TransferLine t={t} /> : receiving ? <p className="faint tiny" role="status">Being received in the background. Fetch it to see its progress here.</p> : null}
    <div className="tl-row">
      {canFetch ? <button className="btn sm" disabled={fetcher.busy} onClick={() => void fetcher.start()}><Download size={12} aria-hidden /> {v.availability === 'corrupt' || t?.state === 'failed' || t?.state === 'cancelled' ? 'Fetch again' : 'Fetch to this PC'}</button> : null}
      {receiving && !t ? <button className="btn sm ghost" disabled={fetcher.busy} onClick={() => void fetcher.start()}>Show progress</button> : null}
      {t?.state === 'running' || t?.state === 'waiting' ? <button className="btn sm ghost" disabled={fetcher.busy} onClick={() => void fetcher.cancel()}><X size={12} aria-hidden /> Cancel</button> : null}
      {v.availability === 'available' && pc && me.detail?.localProjectId ? <button className="btn sm" disabled={!!act.busy} onClick={() => void install(false)}>{act.busy === 'install' ? 'Putting it in place…' : 'Put in my folder'}</button> : null}
      {v.availability === 'available' && image ? <button className="btn sm ghost" aria-expanded={preview} onClick={() => setPreview(!preview)}>{preview ? 'Hide preview' : 'Preview'}</button> : null}
      {v.state === 'proposal' && me.can('edit') ? <button className="btn sm primary" disabled={!!act.busy || (!!a.reservation && !a.reservation.mine && a.reservation.until > Date.now())} title={a.reservation && !a.reservation.mine && a.reservation.until > Date.now() ? 'Someone else holds a reservation on it' : undefined} onClick={() => void accept()}>{act.busy === 'accept' ? 'Making it current…' : 'Make this the current version'}</button> : null}
    </div>
    {v.state === 'proposal' && me.can('edit') && a.reservation && !a.reservation.mine && a.reservation.until > Date.now() ? <p className="faint tiny">{actorWords({ personId: a.reservation.personId, agent: null }, me.people)} holds a reservation, so this can be made the current version once it is released or lapses.</p> : null}
    {fetcher.refusal ? <p className="ckt-error" role="alert">{fetcher.refusal.title}: {fetcher.refusal.message}{fetcher.refusal.next ? ` ${fetcher.refusal.next}` : ''}</p> : null}
    {replaceAsk ? <div className="ckt-note-box" role="alert"><p>A file of yours is at <code>{a.path}</code> and it is none of this artifact’s versions, so it was left alone.</p><div className="tl-row"><button className="btn sm" onClick={() => { setReplaceAsk(false); void install(true); }}>Replace my file</button><button className="btn sm ghost" onClick={() => { setReplaceAsk(false); act.clear(); }}>Keep my file</button></div></div> : <Outcome outcome={act.outcome} />}
    {preview ? <img className="ckt-preview" src={workApi.previewUrl(projectId, a.artifactId, v.versionId)} alt={`Preview of ${a.name}, ${st.label.toLowerCase()}`} /> : null}
  </div>;
}

function TransferLine({ t }: { t: TransferView }) {
  const pct = t.total > 0 ? Math.min(100, Math.floor((t.received / t.total) * 100)) : 0;
  return <div className="ckt-transfer" role="status" aria-live="polite">
    <span>{TRANSFER_WORDS[t.state]} · {progressWords(t)}</span>
    {t.state === 'running' ? <progress max={100} value={pct} aria-label="Received so far">{pct}%</progress> : null}
    {transferCodeWords(t.code) ? <span className="faint tiny">{transferCodeWords(t.code)}</span> : null}
  </div>;
}

/**
 * Fetching a version to this PC: asks for it, then asks again each second while it runs (asking again only reports its
 * progress) and stops when it is done, fails, is cancelled, after 30 minutes, or when the view closes.
 */
export function useFetcher(projectId: string, artifactId: string, versionId: string) {
  const [transfer, setTransfer] = useState<TransferView | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const timer = useRef(0), until = useRef(0), alive = useRef(true);
  useEffect(() => () => { alive.current = false; window.clearTimeout(timer.current); }, []);
  const poll = async () => {
    try {
      const r = await workApi.fetch(projectId, artifactId, versionId);
      if (!alive.current) return;
      setTransfer(r.transfer);
      const running = r.transfer?.state === 'running' || r.transfer?.state === 'waiting' || r.availability === 'fetching' || r.availability === 'queued';
      if (running && Date.now() < until.current) timer.current = window.setTimeout(() => void poll(), 1000);
      else refreshProject(projectId);
    } catch (e) { if (alive.current) setRefusal(refusalOf(e)); }
  };
  return {
    transfer, busy, refusal,
    start: async () => { setBusy(true); setRefusal(null); until.current = Date.now() + 30 * 60_000; window.clearTimeout(timer.current); await poll(); if (alive.current) setBusy(false); },
    cancel: async () => {
      setBusy(true);
      window.clearTimeout(timer.current);
      try { await workApi.cancel(projectId, artifactId, versionId); if (alive.current) setTransfer((t) => (t ? { ...t, state: 'cancelled', code: 'cancelled' } : t)); refreshProject(projectId); }
      catch (e) { if (alive.current) setRefusal(refusalOf(e)); }
      finally { if (alive.current) setBusy(false); }
    },
  };
}

export function Reservation({ projectId, artifact: a, me }: { projectId: string; artifact: ArtifactView; me: Me }) {
  const [ttl, setTtl] = useState(ARTIFACT_LIMITS.reservationMs.default);
  const [, tick] = useState(0);
  useEffect(() => { const t = window.setInterval(() => tick((n) => n + 1), 30_000); return () => window.clearInterval(t); }, []);
  const act = useAction();
  const res = reservationWords(a.reservation);
  const held = a.reservation && !res?.lapsed;
  const id = useId();
  return <section className="ckt-card" aria-label="Editing reservation">
    <h4>Editing reservation</h4>
    {held ? <p>{res!.label}{!a.reservation!.mine ? <> <span className="faint">Held by</span> <PersonLabel personId={a.reservation!.personId} people={me.people} /></> : null}</p>
      : res?.lapsed ? <p className="faint">{res.label}</p>
        : <p className="faint">Not reserved. A reservation tells others you are changing it. It lapses by itself, and a version made while it lapsed is kept as a proposal, never thrown away.</p>}
    {me.can('edit') ? <div className="tl-row">
      {held && a.reservation!.mine ? <button className="btn sm" disabled={!!act.busy} onClick={() => void act.run('release', () => workApi.release(projectId, a.artifactId, newRequestKey()), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; })}><Unlock size={12} aria-hidden /> Release</button>
        : !held ? <>
          <label className="sr-only" htmlFor={`${id}-ttl`}>Reserve for</label>
          <select id={`${id}-ttl`} className="input sm" value={ttl} onChange={(e) => setTtl(Number(e.target.value))}>{RESERVE_CHOICES.map((c) => <option key={c.ms} value={c.ms}>{c.label}</option>)}</select>
          <button className="btn sm" disabled={!!act.busy} onClick={() => void act.run('reserve', () => workApi.reserve(projectId, a.artifactId, a.revision, ttl, newRequestKey()), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; })}><Lock size={12} aria-hidden /> Reserve</button>
        </> : null}
    </div> : null}
    <Outcome outcome={act.outcome} />
  </section>;
}

function NewVersion({ projectId, artifact: a, me }: { projectId: string; artifact: ArtifactView; me: Me }) {
  const [note, setNote] = useState('');
  const [accept, setAccept] = useState(true);
  const act = useAction();
  const key = useRef(newRequestKey());
  const id = useId();
  const blocked = !!a.reservation && !a.reservation.mine && a.reservation.until > Date.now();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run('propose', () => workApi.propose(projectId, a.artifactId, { base: a.headId, note, accept: accept && me.can('edit') && !blocked, requestKey: key.current }), (r) => {
      refreshProject(projectId);
      return { kind: 'done', durability: r.durability, note: r.accepted ? 'It is the current version.' : r.accepted === false ? 'Kept as a proposal beside the current version.' : 'It becomes the current version or a proposal once the host decides.' };
    });
    if (r) { key.current = newRequestKey(); setNote(''); }
  };
  return <section className="ckt-card" aria-label="New version">
    <h4>New version from your folder</h4>
    <p className="faint tiny">Reads the file at <code>{a.path}</code> in your folder for this project, on this PC, and adds it as a new version made on the current one. Nothing else in the folder is read.</p>
    <form className="ckt-form" onSubmit={submit}>
      <div className="field"><label className="label" htmlFor={`${id}-n`}>What changed (optional)</label><input id={`${id}-n`} className="input" value={note} maxLength={ARTIFACT_LIMITS.noteChars} onChange={(e) => setNote(e.target.value)} /></div>
      {me.can('edit') ? <label className="ckt-check"><input type="checkbox" checked={accept && !blocked} disabled={blocked} onChange={(e) => setAccept(e.target.checked)} /> Make it the current version if it is still made on the current one{blocked ? ' (someone else holds a reservation, so it is kept as a proposal)' : ''}</label> : <p className="faint tiny">As a reviewer your version is kept as a proposal for someone who may edit.</p>}
      <Outcome outcome={act.outcome} />
      <div className="tl-row"><button className="btn sm" type="submit" disabled={!!act.busy}><Upload size={12} aria-hidden /> {act.busy ? 'Reading and sending…' : 'Add the new version'}</button></div>
    </form>
  </section>;
}

function Comments({ projectId, artifact: a, me }: { projectId: string; artifact: ArtifactView; me: Me }) {
  const { data, error } = useShared(commentsQuery(projectId, a.artifactId));
  const [body, setBody] = useState('');
  const [on, setOn] = useState<string>('');
  const act = useAction();
  const id = useId();
  const versionNo = (vid: string | null) => (vid ? a.versions.findIndex((v) => v.versionId === vid) + 1 : 0);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run('comment', () => workApi.comment(projectId, a.artifactId, on || null, body, newRequestKey()), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; });
    if (r) setBody('');
  };
  return <section className="ckt-card" aria-label="Comments">
    <h4>{`Comments${a.comments ? ` · ${a.comments}` : ''}`}</h4>
    {!data ? <ReadState what="comments" loading={!error} error={error ?? null} /> : data.comments.length ? <ol className="ckt-comments">
      {data.comments.map((c) => <li key={c.commentId}><p className="ckt-comment-who"><ActorLabel actor={c.author} people={me.people} /><span className="faint">· {c.versionId ? `on version ${versionNo(c.versionId)}` : 'on the artifact'} · {dateWords(c.at)}</span></p><p className="ckt-comment-body">{c.body}</p></li>)}
    </ol> : <p className="faint tiny">No comments yet.</p>}
    {me.can('discuss') ? <form className="ckt-form" onSubmit={submit}>
      <div className="field"><label className="label" htmlFor={`${id}-b`}>Comment</label><textarea id={`${id}-b`} className="textarea" rows={3} value={body} maxLength={ARTIFACT_LIMITS.commentChars} onChange={(e) => setBody(e.target.value)} /></div>
      <div className="tl-row">
        <label className="sr-only" htmlFor={`${id}-v`}>About</label>
        <select id={`${id}-v`} className="input sm" value={on} onChange={(e) => setOn(e.target.value)}><option value="">On the artifact</option>{a.versions.map((v, i) => <option key={v.versionId} value={v.versionId}>{`On version ${i + 1}${v.versionId === a.headId ? ' (current)' : v.state === 'proposal' ? ' (proposal)' : ''}`}</option>)}</select>
        <button className="btn sm" type="submit" disabled={!body.trim() || !!act.busy}>{act.busy ? 'Sending…' : 'Comment'}</button>
      </div>
      <Outcome outcome={act.outcome} />
    </form> : null}
  </section>;
}

function AddArtifactDialog({ projectId, localProjectId, scopes, onClose }: { projectId: string; localProjectId: string; scopes: Scopes; onClose: () => void }) {
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'file' | 'generated'>('file');
  const [scopeId, setScopeId] = useState('project');
  const [note, setNote] = useState('');
  const act = useAction();
  const key = useRef(newRequestKey());
  const id = useId();
  const problem = path ? artifactPathProblem(path) : 'empty';
  const done = act.outcome?.kind === 'done';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act.run('create', () => workApi.createArtifact(projectId, { scopeId, path, ...(name.trim() ? { name: name.trim() } : {}), kind, note, requestKey: key.current }), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability, note: 'Its bytes are sent to the host from this PC. Members fetch them from there.' }; });
  };
  return <Modal title="Add a file as an artifact" size="wide" onClose={onClose} footer={<><button className="btn sm ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>{done ? null : <button className="btn sm primary" type="submit" form={`${id}-f`} disabled={!!problem || !!act.busy}>{act.busy ? 'Reading and sending…' : 'Add it'}</button>}</>}>
    <form id={`${id}-f`} className="ckt-form" onSubmit={submit}>
      <p className="faint">Choose a file inside your folder for this project. Its bytes are copied into the shared project and members who may see it can fetch it. The file in your folder stays as it is.</p>
      <div className="ckt-form-grid wide">
        <div><span className="label">File</span><FilePicker localProjectId={localProjectId} value={path} onChoose={(p) => { setPath(p); if (!name) setName(p.split('/').pop() ?? ''); }} /></div>
        <div>
          <div className="field"><span className="label">Chosen</span><p>{path ? <code className="ckt-break">{path}</code> : <span className="faint">Nothing yet</span>}</p></div>
          <div className="field"><label className="label" htmlFor={`${id}-n`}>Name</label><input id={`${id}-n`} className="input" value={name} maxLength={ARTIFACT_LIMITS.nameChars} onChange={(e) => setName(e.target.value)} /></div>
          <div className="field"><label className="label" htmlFor={`${id}-k`}>Kind</label><select id={`${id}-k`} className="input" value={kind} onChange={(e) => setKind(e.target.value as 'file' | 'generated')}><option value="file">{ARTIFACT_KIND_WORDS.file}</option><option value="generated">{ARTIFACT_KIND_WORDS.generated}</option></select></div>
          <ScopeField id={`${id}-s`} scopes={scopes} value={scopeId} onChange={setScopeId} />
          <div className="field"><label className="label" htmlFor={`${id}-o`}>Note (optional)</label><input id={`${id}-o`} className="input" value={note} maxLength={ARTIFACT_LIMITS.noteChars} onChange={(e) => setNote(e.target.value)} /></div>
        </div>
      </div>
      <Outcome outcome={act.outcome} />
    </form>
  </Modal>;
}

