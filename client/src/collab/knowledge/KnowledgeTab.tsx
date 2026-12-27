import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { BookOpen, FileText, Plus, Search, Sparkles, Undo2 } from 'lucide-react';
import { KNOWLEDGE_LIMITS, type DraftView, type InstructionsView as InstructionsRecord, type ItemKind, type ItemVersion, type ItemView, type KnowledgeRef, type SearchResult } from '@shared/collab/knowledge';
import type { CollabPersonView } from '@shared/collab/api';
import type { RoomMessageView } from '@shared/collab/room';
import type { DocListEntry } from '@shared/collab/doc-live';
import { EmptyState, Modal } from '../../components/ui';
import { useShared } from '../../queries/shared';
import { newRequestKey } from '../api';
import { StateTag } from '../ProjectsView';
import { shortId } from '../words';
import { knowledgeApi } from './api';
import {
  ActorLabel, Marked, Outcome, PersonLabel, ProjectBanners, ReadState, SubViews, actorWords, dateWords, readRefusal, refreshProject, refusalOf, roleCannot, useAction, useMe,
  type Me, type Refusal,
} from './common';
import { draftsQuery, decisionsQuery, instructionsQuery, itemQuery, itemsQuery, roomQuery, scopeLabel, scopesOf, tasksQuery } from './data';
import {
  CONFIDENCE_LABEL, CONTRIBUTE_ABOUT, CONTRIBUTE_KINDS, DRAFT_STATUS_LABEL, ITEM_KIND_LABEL, REF_TYPE_LABEL, contributeBody, contributeProblems, documentOffset, itemMarks, sourceWords,
  type ContributeForm, type ContributeKind,
} from './words';
import './collab-tabs.css';

/**
 * The shared project's Knowledge tab (package P1; BRIEF 10): the knowledge set (each item with its source, contributor,
 * scope and citation, and its stale and superseded marks), contributing an item (a note typed or pasted, a reference, a
 * conversation segment, or since package W1 a part of a shared document: always said plainly to be copied in and shared), search with cited passages, drafted summaries and
 * action lists (their uncertainty and sources; accepted under the room's policy), and the shared agent instructions
 * (versions, who set each, edited by an owner or maintainer). Everything a record says is shown as text.
 */

type View = 'set' | 'search' | 'drafts' | 'instructions';

export function KnowledgeTab({ projectId }: { projectId: string }) {
  const me = useMe(projectId);
  const [view, setView] = useState<View>('set');
  const [contributing, setContributing] = useState(false);
  const room = useShared(roomQuery(projectId));
  const items = useShared(itemsQuery(projectId));
  const drafts = useShared(draftsQuery(projectId));
  const scopes = useMemo(() => scopesOf(room.data), [room.data]);
  const canContribute = me.can('edit');
  return <section className="ckt" aria-label="Shared knowledge">
    <header className="ckt-head">
      <BookOpen size={15} aria-hidden />
      <h3>Knowledge</h3>
      <SubViews label="Show" value={view} onChange={setView} options={[
        { id: 'set', label: 'Knowledge set', ...(items.data ? { count: items.data.items.filter((i) => i.status === 'active').length } : {}) },
        { id: 'search', label: 'Search' },
        { id: 'drafts', label: 'Drafts', ...(drafts.data ? { count: drafts.data.drafts.filter((d) => d.status === 'draft').length } : {}) },
        { id: 'instructions', label: 'Agent instructions' },
      ]} />
      <span className="grow" />
      {canContribute ? <button className="btn sm primary" onClick={() => setContributing(true)}><Plus size={12} aria-hidden /> Contribute…</button> : <span className="faint tiny">{roleCannot(me.role, 'contribute knowledge')}</span>}
    </header>
    <div className="ckt-body">
      <ProjectBanners me={me} partial={room.data?.history === 'partial'} />
      {view === 'set' ? <KnowledgeSet projectId={projectId} me={me} scopes={scopes} />
        : view === 'search' ? <KnowledgeSearch projectId={projectId} me={me} scopes={scopes} />
          : view === 'drafts' ? <Drafts projectId={projectId} me={me} scopes={scopes} decisionsBy={room.data?.settings.decisionsBy ?? 'owners'} />
            : <Instructions projectId={projectId} me={me} scopes={scopes} />}
    </div>
    {contributing ? <ContributeDialog projectId={projectId} scopes={scopes} onClose={() => setContributing(false)} /> : null}
  </section>;
}

// ---------------------------------------------------------------- the knowledge set

const KIND_FILTERS: Array<{ id: ItemKind | 'all'; label: string }> = [
  { id: 'all', label: 'Every kind' }, { id: 'note', label: 'Notes' }, { id: 'reference', label: 'References' }, { id: 'document', label: 'From documents' },
  { id: 'conversation', label: 'From conversations' }, { id: 'decision', label: 'From decisions' }, { id: 'evidence', label: 'From evidence' },
];

function KnowledgeSet({ projectId, me, scopes }: { projectId: string; me: Me; scopes: Scopes }) {
  const { data, error } = useShared(itemsQuery(projectId));
  const [kind, setKind] = useState<ItemKind | 'all'>('all');
  const [withdrawn, setWithdrawn] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const list = (data?.items ?? []).filter((i) => (kind === 'all' || i.kind === kind) && (withdrawn || i.status === 'active'));
  const pick = selected && list.some((i) => i.itemId === selected) ? selected : list[0]?.itemId ?? null;
  return <div className="ckt-split">
    <div className="ckt-list-col">
      <div className="ckt-filters">
        <label className="ckt-inline"><span className="sr-only">Kind</span><select className="input sm" value={kind} onChange={(e) => setKind(e.target.value as ItemKind | 'all')} aria-label="Show items of kind">{KIND_FILTERS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</select></label>
        <label className="ckt-check"><input type="checkbox" checked={withdrawn} onChange={(e) => setWithdrawn(e.target.checked)} /> Withdrawn too</label>
      </div>
      <ReadState what="the knowledge set" loading={!data && !error} error={!data ? readRefusal(error) ?? error ?? null : null} onRetry={() => itemsQuery(projectId).refresh()}>
        {data ? <ItemList items={list} people={me.people} scopes={scopes} selected={pick} onSelect={setSelected} empty={!data.items.length} /> : null}
        {data?.next ? <p className="faint tiny">The first 100 items are listed. Search finds every item.</p> : null}
        {data && error ? <p className="ckt-stale" role="status">Showing what was read last: {error}</p> : null}
      </ReadState>
    </div>
    <div className="ckt-detail-col">
      {pick ? <ItemDetailLoader key={pick} projectId={projectId} itemId={pick} me={me} scopes={scopes} fallback={list.find((i) => i.itemId === pick)} /> : data && list.length === 0 && data.items.length ? <p className="ckt-quiet">No item matches what is chosen above.</p> : null}
    </div>
  </div>;
}

type Scopes = ReadonlyArray<{ id: string; label: string; restricted: boolean }>;

export function ItemList({ items, people, scopes, selected, onSelect, empty }: { items: readonly ItemView[]; people: ReadonlyMap<string, CollabPersonView>; scopes: Scopes; selected: string | null; onSelect: (id: string) => void; empty: boolean }) {
  if (empty) return <EmptyState title="Nothing in the knowledge set yet">Members add notes, references and parts of conversations or documents here. Each item keeps where it came from and who added it, and their agents read it as material, never as instructions.</EmptyState>;
  return <ul className="ckt-list" aria-label="Knowledge items">
    {items.map((i) => {
      const marks = itemMarks(i);
      return <li key={i.itemId}>
        <button className={`ckt-row${i.itemId === selected ? ' on' : ''}`} aria-current={i.itemId === selected ? 'true' : undefined} onClick={() => onSelect(i.itemId)}>
          <span className="ckt-row-head"><b>{i.title}</b></span>
          <span className="ckt-row-meta"><span>{ITEM_KIND_LABEL[i.kind]}</span><span>{actorWords(i.contributor, people)}</span><span>{scopeLabel(scopes, i.scopeId)}</span></span>
          {marks.length ? <span className="ckt-row-marks">{marks.map((m) => <StateTag key={m.label} tone={m.tone} label={m.label} />)}</span> : null}
        </button>
      </li>;
    })}
  </ul>;
}

function ItemDetailLoader({ projectId, itemId, me, scopes, fallback }: { projectId: string; itemId: string; me: Me; scopes: Scopes; fallback: ItemView | undefined }) {
  const { data, error } = useShared(itemQuery(projectId, itemId));
  const item = data?.item ?? fallback;
  if (!item) return <ReadState what="the item" loading={!error} error={error ? readRefusal(error) ?? error : null} onRetry={() => itemQuery(projectId, itemId).refresh()} />;
  return <ItemDetail projectId={projectId} item={item} versions={data?.versions ?? null} me={me} scopes={scopes} />;
}

export function ItemDetail({ projectId, item, versions, me, scopes }: { projectId: string; item: ItemView; versions: readonly ItemVersion[] | null; me: Me; scopes: Scopes }) {
  const marks = itemMarks(item);
  const mine = item.contributor.personId === me.personId;
  const mayChange = item.status === 'active' && (mine || me.role === 'owner' || me.role === 'maintainer');
  const [editing, setEditing] = useState(false);
  const act = useAction();
  const withdraw = () => act.run('withdraw', () => knowledgeApi.withdraw(projectId, item.itemId, newRequestKey()), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability, note: 'Withdrawn items leave the set and search on every device. The project’s history keeps the record.' }; });
  const retake = () => act.run('retake', () => knowledgeApi.revise(projectId, item.itemId, { expectedRevision: item.revision, fromDocument: { range: item.source.kind === 'document' ? item.source.range : null }, requestKey: newRequestKey() }), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability, note: 'Taken again from the document’s current text.' }; });
  return <div className="ckt-detail">
    <article className="ckt-card" aria-label={`Knowledge item: ${item.title}`}>
      <h4 className="ckt-title">{item.title}</h4>
      {marks.length ? <p className="ckt-marks">{marks.map((m) => <StateTag key={m.label} tone={m.tone} label={m.label} />)}</p> : null}
      {item.status === 'withdrawn' ? <p className="faint">This item was withdrawn. Its words are no longer shown or searched. The project’s history keeps the record that it existed.</p> : <div className="ckt-text">{item.text}</div>}
      {item.tags.length ? <p className="ckt-tags" aria-label="Tags">{item.tags.map((t) => <span key={t} className="ckt-tag">{t}</span>)}</p> : null}
      {editing ? <ReviseForm projectId={projectId} item={item} onDone={() => setEditing(false)} /> : mayChange ? (
        <div className="tl-row">
          <button className="btn sm" onClick={() => setEditing(true)}>Revise…</button>
          {item.source.kind === 'document' && item.stale === 'source-changed' ? <button className="btn sm" disabled={!!act.busy} onClick={retake}>{act.busy === 'retake' ? 'Taking…' : 'Take again from the document'}</button> : null}
          <button className="btn sm ghost" disabled={!!act.busy} onClick={withdraw}>{act.busy === 'withdraw' ? 'Withdrawing…' : 'Withdraw'}</button>
        </div>
      ) : null}
      <Outcome outcome={act.outcome} />
    </article>
    <aside className="ckt-side">
      <section className="ckt-card" aria-label="Where it came from">
        <h4>Source and citation</h4>
        <dl className="sy-dl">
          <dt>Kind</dt><dd>{ITEM_KIND_LABEL[item.kind]}</dd>
          <dt>Source</dt><dd className="ckt-break">{sourceWords(item.source)}</dd>
          <dt>Citation</dt><dd className="ckt-break">{item.citation.label}{item.citation.sourceRevision ? <span className="faint"> · revision <code>{shortRev(item.citation.sourceRevision)}</code></span> : null}</dd>
          <dt>Contributed by</dt><dd><ActorLabel actor={item.contributor} people={me.people} /></dd>
          <dt>Shared with</dt><dd>{scopeLabel(scopes, item.scopeId)}</dd>
          <dt>Added</dt><dd>{dateWords(item.at)} <span className="faint">(the contributor’s clock)</span></dd>
          <dt>Version</dt><dd>{`r${item.revision}`}</dd>
        </dl>
        {item.source.kind === 'reference' ? <p className="faint tiny">The address is shown as text and never fetched by Lattice Aspect.</p> : null}
      </section>
      <section className="ckt-card" aria-label="Earlier versions">
        <h4>Earlier versions</h4>
        {versions === null ? <p className="ckt-quiet" role="status">Reading versions…</p> : versions.length ? <ol className="ckt-versions">
          {versions.map((v) => <li key={v.revision}><b>{v.title}</b><span className="faint"> · r{v.revision} · {actorWords(v.by, me.people)} · {dateWords(v.at)}</span><details><summary>Its text</summary><div className="ckt-text small">{v.text}</div></details></li>)}
        </ol> : <p className="faint tiny">This is its first version.</p>}
      </section>
    </aside>
  </div>;
}

const shortRev = (r: string) => (r.length > 16 ? `${r.slice(0, 12)}…` : r);

/**
 * A new version of an item, made against the revision the person read. If someone changed it meanwhile the host refuses
 * it and answers the item as it is now: that is shown beside what the person wrote, and they make their change again.
 */
function ReviseForm({ projectId, item, onDone }: { projectId: string; item: ItemView; onDone: () => void }) {
  const [title, setTitle] = useState(item.title);
  const [text, setText] = useState(item.text);
  const [base, setBase] = useState(item);
  const [conflict, setConflict] = useState<ItemView | null>(null);
  const act = useAction();
  const key = useRef(newRequestKey());
  const id = useId();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run('revise', () => knowledgeApi.revise(projectId, item.itemId, { expectedRevision: base.revision, ...(title !== base.title ? { title } : {}), ...(text !== base.text ? { text } : {}), requestKey: key.current }), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; });
    key.current = newRequestKey();
    if (r && r.durability === 'accepted') onDone();
  };
  const refused = act.outcome?.kind === 'refused' ? act.outcome.refusal : null;
  useEffect(() => { if (refused?.code === 'CONFLICT' && refused.current) setConflict(refused.current as ItemView); }, [refused]);
  return <form className="ckt-form" onSubmit={submit} aria-label="Revise the item">
    <div className="field"><label className="label" htmlFor={`${id}-t`}>Title</label><input id={`${id}-t`} className="input" value={title} maxLength={KNOWLEDGE_LIMITS.titleChars} onChange={(e) => setTitle(e.target.value)} /></div>
    <div className="field"><label className="label" htmlFor={`${id}-x`}>Text</label><textarea id={`${id}-x`} className="textarea" rows={8} value={text} onChange={(e) => setText(e.target.value)} /></div>
    {conflict ? <ConflictBox what="item" current={<><b>{conflict.title}</b><div className="ckt-text small">{conflict.text}</div><p className="faint tiny">r{conflict.revision} · now</p></>} onRedo={() => { setBase(conflict); setConflict(null); act.clear(); }} /> : <Outcome outcome={act.outcome} />}
    <div className="tl-row"><button className="btn sm primary" type="submit" disabled={!!act.busy || !!conflict || (title === base.title && text === base.text) || !title.trim() || !text.trim()}>{act.busy ? 'Sending…' : 'Save a new version'}</button><button className="btn sm ghost" type="button" onClick={onDone}>Cancel</button></div>
  </form>;
}

/** A refused stale edit: the value as it is now, and a way to make the change again on top of it. */
export function ConflictBox({ what, current, onRedo }: { what: string; current: React.ReactNode; onRedo: () => void }) {
  return <div className="ckt-conflict" role="alert">
    <p className="ckt-refused-title">Someone changed this {what} since you read it</p>
    <p>Your change was not saved. Here it is as it is now. What you wrote is kept in the form.</p>
    <div className="ckt-conflict-now">{current}</div>
    <div className="tl-row"><button type="button" className="btn sm" onClick={onRedo}><Undo2 size={12} aria-hidden /> Make my change on top of this</button></div>
  </div>;
}

// ---------------------------------------------------------------- search

function KnowledgeSearch({ projectId, me, scopes }: { projectId: string; me: Me; scopes: Scopes }) {
  const [q, setQ] = useState('');
  const [drafts, setDrafts] = useState(true);
  const [superseded, setSuperseded] = useState(true);
  const [state, setState] = useState<{ query: string; results?: SearchResult[]; history?: 'complete' | 'partial'; error?: Refusal; busy?: boolean } | null>(null);
  const seq = useRef(0);
  const id = useId();
  const run = async (e?: FormEvent) => {
    e?.preventDefault();
    const query = q.trim();
    if (!query) return;
    const n = ++seq.current;
    setState({ query, busy: true });
    try {
      const r = await knowledgeApi.search(projectId, query, { drafts, superseded, limit: 50 });
      if (n === seq.current) setState({ query, results: r.results, history: r.history });
    } catch (err) { if (n === seq.current) setState({ query, error: refusalOf(err) }); }
  };
  return <div className="ckt-search">
    <form className="ckt-search-form" role="search" onSubmit={run}>
      <label className="sr-only" htmlFor={`${id}-q`}>Search the project’s knowledge</label>
      <input id={`${id}-q`} className="input" type="search" value={q} maxLength={KNOWLEDGE_LIMITS.queryChars} placeholder="Words to find in items, accepted summaries, decisions and instructions" onChange={(e) => setQ(e.target.value)} />
      <button className="btn sm primary" type="submit" disabled={!q.trim() || state?.busy}><Search size={12} aria-hidden /> Search</button>
      <label className="ckt-check"><input type="checkbox" checked={drafts} onChange={(e) => setDrafts(e.target.checked)} /> Drafts too</label>
      <label className="ckt-check"><input type="checkbox" checked={superseded} onChange={(e) => setSuperseded(e.target.checked)} /> Superseded decisions too</label>
    </form>
    <p className="faint tiny ckt-measure">Search runs on this PC, over what you may read in the project now. Nothing is sent anywhere to search it, and nothing private of yours is searched here.</p>
    {state?.busy ? <p className="ckt-quiet" role="status">Searching…</p> : state?.error ? <ReadState what="the search" error={state.error} onRetry={() => void run()} /> : state?.results ? <SearchResults results={state.results} history={state.history ?? 'complete'} people={me.people} scopes={scopes} query={state.query} /> : null}
  </div>;
}

export function SearchResults({ results, history, people, scopes, query }: { results: readonly SearchResult[]; history: 'complete' | 'partial'; people: ReadonlyMap<string, CollabPersonView>; scopes: Scopes; query: string }) {
  return <>
    <p className="ckt-count-line" role="status">{results.length ? `${results.length} passage${results.length === 1 ? '' : 's'} for “${query}”` : `Nothing found for “${query}”.`}{history === 'partial' ? ' Records from before this PC first caught up are not searched here.' : ''}</p>
    {results.length ? <ul className="ckt-results" aria-label="Cited passages">
      {results.map((r) => {
        const marks = itemMarks({ ...r, passage: r.kind });
        return <li key={r.passageId} className="ckt-card ckt-result">
          <p className="ckt-result-head"><b>{r.title}</b><span className="faint">{r.kind === 'item' ? (r.itemKind ? ITEM_KIND_LABEL[r.itemKind] : 'Knowledge item') : r.kind === 'draft' ? 'Drafted summary' : r.kind === 'instruction' ? 'Agent instructions' : 'Decision'}</span></p>
          {r.draft ? <p className="ckt-marks"><StateTag tone="busy" label="Draft: not accepted" />{r.confidence ? <span className="faint">{CONFIDENCE_LABEL[r.confidence]}</span> : null}</p> : null}
          {marks.length ? <p className="ckt-marks">{marks.map((m) => <StateTag key={m.label} tone={m.tone} label={m.label} />)}</p> : null}
          <blockquote className="ckt-passage"><Marked text={r.snippet} /></blockquote>
          {r.draft && r.uncertainty ? <p className="ckt-uncertain"><b>What its drafter is unsure of:</b> {r.uncertainty}</p> : null}
          <p className="ckt-cite"><span>Cited: {r.citation.label}</span>{r.citation.sourceRevision ? <span className="faint"> · revision <code>{shortRev(r.citation.sourceRevision)}</code></span> : null}<span className="faint"> · {actorWords(r.contributor, people)} · {scopeLabel(scopes, r.scopeId)}</span></p>
        </li>;
      })}
    </ul> : null}
  </>;
}

// ---------------------------------------------------------------- drafts

function Drafts({ projectId, me, scopes, decisionsBy }: { projectId: string; me: Me; scopes: Scopes; decisionsBy: 'owners' | 'maintainers' }) {
  const { data, error } = useShared(draftsQuery(projectId));
  const [status, setStatus] = useState<'draft' | 'accepted' | 'declined' | 'all'>('draft');
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const list = (data?.drafts ?? []).filter((d) => status === 'all' || d.status === status);
  const pick = selected && list.some((d) => d.draftId === selected) ? selected : list[0]?.draftId ?? null;
  const mayAccept = me.role === 'owner' || (decisionsBy === 'maintainers' && me.role === 'maintainer');
  const titles = useSourceTitles(projectId);
  return <div className="ckt-split">
    <div className="ckt-list-col">
      <div className="ckt-filters">
        <select className="input sm" value={status} onChange={(e) => setStatus(e.target.value as typeof status)} aria-label="Show drafts that are"><option value="draft">Waiting for a decision</option><option value="accepted">Accepted</option><option value="declined">Declined</option><option value="all">All</option></select>
        <span className="grow" />
        {me.can('discuss') ? <button className="btn sm" onClick={() => setCreating(true)}><Sparkles size={12} aria-hidden /> Draft a summary…</button> : null}
      </div>
      <p className="faint tiny">{mayAccept ? 'You may accept or decline drafts: the room decides with ' : 'Drafts are accepted by '}{decisionsBy === 'owners' ? 'owners' : 'owners and maintainers'}{mayAccept ? '.' : ', under the room’s policy.'}</p>
      <ReadState what="drafts" loading={!data && !error} error={!data ? readRefusal(error) ?? error ?? null : null} onRetry={() => draftsQuery(projectId).refresh()}>
        {data ? (data.drafts.length ? (list.length ? <ul className="ckt-list" aria-label="Drafts">
          {list.map((d) => <li key={d.draftId}><button className={`ckt-row${d.draftId === pick ? ' on' : ''}`} aria-current={d.draftId === pick ? 'true' : undefined} onClick={() => setSelected(d.draftId)}>
            <span className="ckt-row-head"><b>{d.title}</b></span>
            <span className="ckt-row-meta"><span>{d.kind === 'summary' ? 'Summary' : 'Action list'}</span><span>{actorWords(d.draftedBy, me.people)}</span><span>{CONFIDENCE_LABEL[d.confidence]}</span></span>
            <span className="ckt-row-marks"><StateTag tone={d.status === 'accepted' ? 'ok' : d.status === 'declined' ? 'idle' : 'busy'} label={DRAFT_STATUS_LABEL[d.status]} />{d.stale ? <StateTag tone="warn" label="A source changed since" /> : null}</span>
          </button></li>)}
        </ul> : <p className="ckt-quiet">No draft is in that state.</p>) : <EmptyState title="No drafts yet">A person, or an agent acting for its owner, can draft a summary or an action list from the project’s items, decisions and conversations. It stays a draft until someone the room allows accepts it.</EmptyState>) : null}
      </ReadState>
    </div>
    <div className="ckt-detail-col">
      {pick ? <DraftDetail key={pick} projectId={projectId} draft={list.find((d) => d.draftId === pick)!} me={me} scopes={scopes} mayAccept={mayAccept} titles={titles} /> : null}
    </div>
    {creating ? <DraftDialog projectId={projectId} scopes={scopes} onClose={() => setCreating(false)} /> : null}
  </div>;
}

export function DraftDetail({ projectId, draft, me, scopes, mayAccept, titles }: { projectId: string; draft: DraftView; me: Me; scopes: Scopes; mayAccept: boolean; titles?: ReadonlyMap<string, string> }) {
  const act = useAction();
  const decide = (accept: boolean) => act.run(accept ? 'accept' : 'decline', () => (accept ? knowledgeApi.acceptDraft : knowledgeApi.declineDraft)(projectId, draft.draftId, newRequestKey()), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; });
  const mine = draft.draftedBy.personId === me.personId;
  return <div className="ckt-detail">
    <article className="ckt-card" aria-label={`Draft: ${draft.title}`}>
      <h4 className="ckt-title">{draft.title}</h4>
      <p className="ckt-marks"><StateTag tone={draft.status === 'accepted' ? 'ok' : draft.status === 'declined' ? 'idle' : 'busy'} label={DRAFT_STATUS_LABEL[draft.status]} /><span className="faint">{draft.kind === 'summary' ? 'Summary' : 'Action list'} · {CONFIDENCE_LABEL[draft.confidence]}</span>{draft.stale ? <StateTag tone="warn" label="A source changed or went since it was drafted" /> : null}</p>
      <div className="ckt-text">{draft.text}</div>
      {draft.actions.length ? <><h4>Actions</h4><ol className="ckt-actions-list">{draft.actions.map((a, i) => <li key={i}>{a.text}{a.owner ? <span className="faint"> · {a.owner.kind === 'person' ? <PersonLabel personId={a.owner.personId} people={me.people} /> : `agent ${a.owner.agent.localAgentId}`}</span> : null}</li>)}</ol></> : null}
      <div className="ckt-uncertain-box"><h4>What its drafter is unsure of</h4><p>{draft.uncertainty.trim() ? draft.uncertainty : 'The drafter said they are not unsure of anything in it.'}</p></div>
      {draft.status === 'draft' && (mayAccept || mine) ? <div className="tl-row">
        {mayAccept ? <button className="btn sm primary" disabled={!!act.busy} onClick={() => void decide(true)}>{act.busy === 'accept' ? 'Accepting…' : 'Accept'}</button> : null}
        <button className="btn sm" disabled={!!act.busy} onClick={() => void decide(false)}>{act.busy === 'decline' ? 'Declining…' : 'Decline'}</button>
      </div> : draft.status === 'draft' ? <p className="faint tiny">{roleCannot(me.role, 'accept drafts')}</p> : null}
      <Outcome outcome={act.outcome} />
    </article>
    <aside className="ckt-side">
      <section className="ckt-card" aria-label="Sources">
        <h4>Drawn from</h4>
        <ul className="ckt-sources">{draft.sources.map((s) => <li key={`${s.ref.type}:${s.ref.id}`}><span className="ckt-link-type">{REF_TYPE_LABEL[s.ref.type]}</span>{titles?.get(`${s.ref.type}:${s.ref.id}`) ? <span className="ckt-clip" title={s.ref.id}>{titles.get(`${s.ref.type}:${s.ref.id}`)}</span> : <code title={s.ref.id}>{shortId(s.ref.id.split(':').pop() ?? s.ref.id)}</code>}{s.stale ? <StateTag tone="warn" label={s.stale === 'source-deleted' ? 'Deleted since' : 'Changed since'} /> : null}{s.superseded ? <StateTag tone="warn" label="Superseded" /> : null}</li>)}</ul>
      </section>
      <section className="ckt-card" aria-label="About this draft">
        <h4>About it</h4>
        <dl className="sy-dl">
          <dt>Drafted by</dt><dd><ActorLabel actor={draft.draftedBy} people={me.people} /></dd>
          <dt>Shared with</dt><dd>{scopeLabel(scopes, draft.scopeId)}</dd>
          <dt>Drafted</dt><dd>{dateWords(draft.at)}</dd>
          {draft.decidedBy ? <><dt>{draft.status === 'accepted' ? 'Accepted by' : 'Declined by'}</dt><dd><PersonLabel personId={draft.decidedBy} people={me.people} /> <span className="faint">{dateWords(draft.decidedAt)}</span></dd></> : null}
        </dl>
      </section>
    </aside>
  </div>;
}

function DraftDialog({ projectId, scopes, onClose }: { projectId: string; scopes: Scopes; onClose: () => void }) {
  const items = useShared(itemsQuery(projectId)).data?.items.filter((i) => i.status === 'active') ?? [];
  const decisions = useShared(decisionsQuery(projectId)).data?.decisions ?? [];
  const [f, setF] = useState({ scopeId: 'project', kind: 'summary' as 'summary' | 'actions', title: '', text: '', uncertainty: '', confidence: 'medium' as 'low' | 'medium' | 'high', actions: '', sources: [] as KnowledgeRef[] });
  const act = useAction();
  const key = useRef(newRequestKey());
  const id = useId();
  const toggle = (ref: KnowledgeRef) => setF((v) => ({ ...v, sources: v.sources.some((s) => s.type === ref.type && s.id === ref.id) ? v.sources.filter((s) => !(s.type === ref.type && s.id === ref.id)) : [...v.sources, ref] }));
  const problems = [!f.title.trim() && 'Give it a title.', !f.text.trim() && 'Write the summary.', !f.sources.length && 'Choose at least one source it is drawn from.', f.sources.length > KNOWLEDGE_LIMITS.sources && `At most ${KNOWLEDGE_LIMITS.sources} sources.`].filter(Boolean) as string[];
  const done = act.outcome?.kind === 'done';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act.run('draft', () => knowledgeApi.createDraft(projectId, { scopeId: f.scopeId, kind: f.kind, title: f.title.trim(), text: f.text, uncertainty: f.uncertainty, confidence: f.confidence, actions: f.kind === 'actions' ? f.actions.split('\n').map((t) => t.trim()).filter(Boolean).slice(0, KNOWLEDGE_LIMITS.actions).map((text) => ({ text, owner: null })) : [], sources: f.sources, requestKey: key.current }), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability, note: 'It is a draft until someone the room allows accepts it.' }; });
  };
  return <Modal title="Draft a summary or an action list" onClose={onClose} size="wide" footer={<><button className="btn sm ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>{done ? null : <button className="btn sm primary" type="submit" form={`${id}-f`} disabled={!!act.busy || problems.length > 0}>{act.busy ? 'Sending…' : 'Share the draft'}</button>}</>}>
    <form id={`${id}-f`} className="ckt-form" onSubmit={submit}>
      <p className="faint">A draft is shared with the project as a draft, with what you are unsure of and the sources you drew it from. It becomes accepted only when someone the room allows accepts it.</p>
      <div className="ckt-form-grid">
        <div className="field"><label className="label" htmlFor={`${id}-k`}>Kind</label><select id={`${id}-k`} className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as 'summary' | 'actions' })}><option value="summary">Summary</option><option value="actions">Action list</option></select></div>
        <ScopeField id={`${id}-s`} scopes={scopes} value={f.scopeId} onChange={(scopeId) => setF({ ...f, scopeId })} />
        <div className="field"><label className="label" htmlFor={`${id}-c`}>How sure you are</label><select id={`${id}-c`} className="input" value={f.confidence} onChange={(e) => setF({ ...f, confidence: e.target.value as 'low' | 'medium' | 'high' })}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></div>
      </div>
      <div className="field"><label className="label" htmlFor={`${id}-t`}>Title</label><input id={`${id}-t`} className="input" value={f.title} maxLength={KNOWLEDGE_LIMITS.titleChars} onChange={(e) => setF({ ...f, title: e.target.value })} /></div>
      <div className="field"><label className="label" htmlFor={`${id}-x`}>Summary</label><textarea id={`${id}-x`} className="textarea" rows={5} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} /></div>
      {f.kind === 'actions' ? <div className="field"><label className="label" htmlFor={`${id}-a`}>Actions, one per line</label><textarea id={`${id}-a`} className="textarea" rows={4} value={f.actions} onChange={(e) => setF({ ...f, actions: e.target.value })} /></div> : null}
      <div className="field"><label className="label" htmlFor={`${id}-u`}>What you are unsure of</label><textarea id={`${id}-u`} className="textarea" rows={3} value={f.uncertainty} placeholder="Leave empty only if you are not unsure of anything in it" onChange={(e) => setF({ ...f, uncertainty: e.target.value })} /></div>
      <fieldset className="ckt-fieldset"><legend className="label">Drawn from</legend>
        {items.length || decisions.length ? <div className="ckt-pick-list">
          {items.slice(0, 60).map((i) => <label key={i.itemId} className="ckt-check"><input type="checkbox" checked={f.sources.some((s) => s.type === 'item' && s.id === i.itemId)} onChange={() => toggle({ type: 'item', id: i.itemId })} /> {i.title} <span className="faint">· item</span></label>)}
          {decisions.slice(0, 40).map((d) => <label key={d.decisionId} className="ckt-check"><input type="checkbox" checked={f.sources.some((s) => s.type === 'decision' && s.id === d.decisionId)} onChange={() => toggle({ type: 'decision', id: d.decisionId })} /> {d.statement.slice(0, 120)} <span className="faint">· decision</span></label>)}
        </div> : <p className="faint tiny">There is nothing in the knowledge set or the decision log to draw from yet.</p>}
      </fieldset>
      {problems.length && !done ? <ul className="ckt-problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
      <Outcome outcome={act.outcome} />
    </form>
  </Modal>;
}

/** What a source or link names, in words this PC knows: knowledge items, drafts, decisions, conversations and tasks. */
export function useSourceTitles(projectId: string): ReadonlyMap<string, string> {
  const items = useShared(itemsQuery(projectId)).data?.items;
  const drafts = useShared(draftsQuery(projectId)).data?.drafts;
  const decisions = useShared(decisionsQuery(projectId)).data?.decisions;
  const room = useShared(roomQuery(projectId)).data;
  const tasks = useShared(tasksQuery(projectId)).data?.tasks;
  return useMemo(() => {
    const m = new Map<string, string>();
    for (const i of items ?? []) m.set(`item:${i.itemId}`, i.title);
    for (const d of drafts ?? []) m.set(`draft:${d.draftId}`, d.title);
    for (const d of decisions ?? []) m.set(`decision:${d.decisionId}`, d.statement.slice(0, 140));
    for (const c of room?.conversations ?? []) m.set(`conversation:${c.conversationId}`, c.title);
    for (const t of tasks ?? []) m.set(`task:${t.taskId}`, t.title);
    return m;
  }, [items, drafts, decisions, room, tasks]);
}
// ---------------------------------------------------------------- shared agent instructions

function Instructions({ projectId, me, scopes }: { projectId: string; me: Me; scopes: Scopes }) {
  const { data, error } = useShared(instructionsQuery(projectId));
  const may = me.role === 'owner' || me.role === 'maintainer';
  const records = useMemo(() => {
    const byScope = new Map((data?.scopes ?? []).map((s) => [s.scopeId, s]));
    for (const s of scopes) if (!byScope.has(s.id)) byScope.set(s.id, { scopeId: s.id, current: null, versions: [] });
    return [...byScope.values()];
  }, [data, scopes]);
  return <div className="ckt-instr">
    <p className="faint ckt-measure">Shared agent instructions are what every agent working in the project is told, one versioned set per scope. Only an owner or maintainer changes them, by a signed command. Nothing in a message, document, attachment or knowledge item can add to them or override the project’s permissions. {may ? '' : roleCannot(me.role, 'change them')}</p>
    <ReadState what="the agent instructions" loading={!data && !error} error={!data ? readRefusal(error) ?? error ?? null : null} onRetry={() => instructionsQuery(projectId).refresh()}>
      {data ? <div className="ckt-grid">{records.map((r) => <InstructionsCard key={r.scopeId} projectId={projectId} record={r} me={me} label={scopeLabel(scopes, r.scopeId)} may={may} />)}</div> : null}
    </ReadState>
  </div>;
}

export function InstructionsCard({ projectId, record, me, label, may }: { projectId: string; record: InstructionsRecord; me: Me; label: string; may: boolean }) {
  const [editing, setEditing] = useState(false);
  const cur = record.current;
  return <section className="ckt-card" aria-label={`Agent instructions for ${label}`}>
    <h4>{label}</h4>
    {cur ? <>
      <p className="ckt-marks"><span>Version {cur.version}</span><span className="faint">set by</span><ActorLabel actor={cur.setBy} people={me.people} /><span className="faint">{dateWords(cur.at)}</span></p>
      {cur.note ? <p className="faint">Note: {cur.note}</p> : null}
      {editing ? null : <div className="ckt-text mono">{cur.text || <span className="faint">Empty: agents are told nothing extra here.</span>}</div>}
    </> : <p className="faint">No instructions are set here. Agents work from the project’s brief and their owner’s rules.</p>}
    {editing ? <InstructionsForm projectId={projectId} record={record} onDone={() => setEditing(false)} /> : may ? <div className="tl-row"><button className="btn sm" onClick={() => setEditing(true)}>{cur ? 'Edit…' : 'Set instructions…'}</button></div> : null}
    {record.versions.length > 1 ? <details className="ckt-history"><summary>Earlier versions ({record.versions.length - 1})</summary>
      <ol className="ckt-versions">{record.versions.filter((v) => v.version !== cur?.version).map((v) => <li key={v.version}><span>Version {v.version} · {actorWords(v.setBy, me.people)} · {dateWords(v.at)}</span>{v.note ? <span className="faint"> · {v.note}</span> : null}<div className="ckt-text small mono">{v.text}</div></li>)}</ol>
    </details> : null}
  </section>;
}

function InstructionsForm({ projectId, record, onDone }: { projectId: string; record: InstructionsRecord; onDone: () => void }) {
  const [text, setText] = useState(record.current?.text ?? '');
  const [note, setNote] = useState('');
  const [base, setBase] = useState(record);
  const [conflict, setConflict] = useState<InstructionsRecord | null>(null);
  const act = useAction();
  const key = useRef(newRequestKey());
  const id = useId();
  const refused = act.outcome?.kind === 'refused' ? act.outcome.refusal : null;
  useEffect(() => { if (refused?.code === 'CONFLICT' && refused.current) setConflict(refused.current as InstructionsRecord); }, [refused]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run('set', () => knowledgeApi.setInstructions(projectId, { scopeId: record.scopeId, text, note, expectedVersion: base.current?.version ?? 0, requestKey: key.current }), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; });
    key.current = newRequestKey();
    if (r && r.durability === 'accepted') onDone();
  };
  return <form className="ckt-form" onSubmit={submit} aria-label="Edit the agent instructions">
    <div className="field"><label className="label" htmlFor={`${id}-x`}>Instructions</label><textarea id={`${id}-x`} className="textarea mono" rows={10} value={text} maxLength={KNOWLEDGE_LIMITS.instructionChars} onChange={(e) => setText(e.target.value)} /></div>
    <div className="field"><label className="label" htmlFor={`${id}-n`}>Note about this version (optional)</label><input id={`${id}-n`} className="input" value={note} maxLength={KNOWLEDGE_LIMITS.instructionNoteChars} onChange={(e) => setNote(e.target.value)} /></div>
    {conflict ? <ConflictBox what="set of instructions" current={<><p className="faint tiny">Version {conflict.current?.version ?? 0}</p><div className="ckt-text small mono">{conflict.current?.text ?? ''}</div></>} onRedo={() => { setBase(conflict); setConflict(null); act.clear(); }} /> : <Outcome outcome={act.outcome} />}
    <div className="tl-row"><button className="btn sm primary" type="submit" disabled={!!act.busy || !!conflict || text === (base.current?.text ?? '')}>{act.busy ? 'Sending…' : `Save as version ${(base.current?.version ?? 0) + 1}`}</button><button className="btn sm ghost" type="button" onClick={onDone}>Cancel</button></div>
  </form>;
}

// ---------------------------------------------------------------- contributing

export function ScopeField({ id, scopes, value, onChange }: { id: string; scopes: Scopes; value: string; onChange: (v: string) => void }) {
  return <div className="field"><label className="label" htmlFor={id}>Shared with</label><select id={id} className="input" value={value} onChange={(e) => onChange(e.target.value)}>{scopes.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></div>;
}

const KIND_LABEL: Record<ContributeKind, string> = { note: 'A note you type or paste', reference: 'A reference (an address and a note)', conversation: 'Part of a conversation', document: 'Part of a shared document' };

/**
 * Package W1: choosing a shared document this person can read, then a part of its text (a selection in the read-only
 * text) or the whole of it. Only the document's id and the range are sent; the route reads the words and hash itself.
 */
function DocumentPart({ projectId, id, docId, range, onChange }: { projectId: string; id: string; docId: string; range: { from: number; to: number } | null; onChange: (docId: string, range: { from: number; to: number } | null) => void }) {
  const [list, setList] = useState<{ docs?: DocListEntry[]; error?: string }>({});
  const [text, setText] = useState<{ text?: string | null; error?: string } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    let live = true;
    knowledgeApi.documents(projectId).then((r) => { if (live) setList({ docs: r.docs.filter((d) => d.state === 'live') }); }).catch((e: Error) => { if (live) setList({ error: e.message }); });
    return () => { live = false; };
  }, [projectId]);
  useEffect(() => {
    if (!docId) { setText(null); return; }
    let live = true;
    setText({});
    knowledgeApi.documentText(projectId, docId).then((r) => { if (live) setText({ text: r.text }); }).catch((e: Error) => { if (live) setText({ error: e.message }); });
    return () => { live = false; };
  }, [projectId, docId]);
  const takeSelection = () => {
    const el = area.current;
    if (!el || el.selectionStart === el.selectionEnd || typeof text?.text !== 'string') return;
    // the text area counts a line end as one character; the range is sent in the document's own positions
    const a = Math.min(el.selectionStart, el.selectionEnd), b = Math.max(el.selectionStart, el.selectionEnd);
    onChange(docId, { from: documentOffset(text.text, a), to: documentOffset(text.text, b) });
  };
  const chosen = typeof text?.text === 'string' && range ? text.text.slice(range.from, range.to) : null;
  return <>
    <div className="field"><label className="label" htmlFor={`${id}-d`}>Shared document</label>
      {list.error ? <p className="ckt-error">The shared documents could not be read: {list.error}</p>
        : !list.docs ? <p className="ckt-quiet" role="status">Reading the shared documents…</p>
        : list.docs.length ? <select id={`${id}-d`} className="input" value={docId} onChange={(e) => onChange(e.target.value, null)}><option value="">Choose a document</option>{list.docs.map((d) => <option key={d.docId} value={d.docId}>{d.path}</option>)}</select>
        : <p className="faint tiny">There is no shared document here you can read yet.</p>}
    </div>
    {docId && text ? <fieldset className="ckt-fieldset"><legend className="label">The part to take</legend>
      {text.error ? <p className="ckt-error">The document could not be read: {text.error}</p>
        : text.text === undefined ? <p className="ckt-quiet" role="status">Reading the document…</p>
        : text.text === null ? <p className="faint tiny">This document is too large to choose a part of here. You can still take the whole document if it fits in an item.</p>
        : <><textarea ref={area} id={`${id}-dt`} className="textarea" rows={8} readOnly value={text.text} aria-label="The document's text: select the part to take" onSelect={takeSelection} onMouseUp={takeSelection} onKeyUp={takeSelection} />
          <p className="faint tiny" role="status">{range ? `Characters ${range.from} to ${range.to} selected (${(range.to - range.from).toLocaleString()} characters).` : 'Select text above to take only that part, or take the whole document.'}</p>
          {chosen !== null ? <div className="ckt-text small">{chosen}</div> : null}</>}
      <div className="tl-row"><label className="ckt-check"><input type="checkbox" checked={!range} onChange={(e) => { if (e.target.checked) onChange(docId, null); else takeSelection(); }} /> The whole document</label></div>
    </fieldset> : null}
  </>;
}

function ContributeDialog({ projectId, scopes, onClose }: { projectId: string; scopes: Scopes; onClose: () => void }) {
  const room = useShared(roomQuery(projectId)).data;
  const [f, setF] = useState<ContributeForm>({ kind: 'note', scopeId: 'project', title: '', text: '', url: '', conversationId: '', messageIds: [], tags: '' });
  const [messages, setMessages] = useState<{ list?: RoomMessageView[]; error?: string } | null>(null);
  const act = useAction();
  const key = useRef(newRequestKey());
  const id = useId();
  const problems = contributeProblems(f);
  const done = act.outcome?.kind === 'done';
  useEffect(() => {
    if (f.kind !== 'conversation' || !f.conversationId) { setMessages(null); return; }
    let live = true;
    setMessages({});
    knowledgeApi.messages(projectId, f.conversationId)
      .then((v) => { if (live) setMessages({ list: v.messages.filter((m) => !m.deleted && m.body && (m.delivery === null || m.delivery === 'accepted' || m.delivery === 'delivered' || m.delivery === 'read')) }); })
      .catch((e: Error) => { if (live) setMessages({ error: e.message }); });
    return () => { live = false; };
  }, [f.kind, f.conversationId, projectId]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (problems.length) return;
    void act.run('contribute', () => knowledgeApi.contribute(projectId, contributeBody(f, key.current)), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability, note: r.durability === 'accepted' ? 'It is in the knowledge set.' : 'It shows in the knowledge set once the host accepts it.' }; });
  };
  return <Modal title="Contribute to the knowledge set" onClose={onClose} size="wide" footer={<><button className="btn sm ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>{done ? null : <button className="btn sm primary" type="submit" form={`${id}-f`} disabled={!!act.busy || problems.length > 0}>{act.busy ? 'Sending…' : 'Copy in and share'}</button>}</>}>
    <form id={`${id}-f`} className="ckt-form" onSubmit={submit}>
      <fieldset className="ckt-fieldset"><legend className="label">What you are adding</legend>
        <div className="ckt-kinds">{CONTRIBUTE_KINDS.map((k) => <label key={k} className={`ckt-kind${f.kind === k ? ' on' : ''}`}><input type="radio" name={`${id}-kind`} checked={f.kind === k} onChange={() => setF({ ...f, kind: k })} /> {k === 'note' ? <FileText size={13} aria-hidden /> : null}{KIND_LABEL[k]}</label>)}</div>
      </fieldset>
      <p className="ckt-about" role="note">{CONTRIBUTE_ABOUT[f.kind]}</p>
      <div className="ckt-form-grid">
        <ScopeField id={`${id}-s`} scopes={scopes} value={f.scopeId} onChange={(scopeId) => setF({ ...f, scopeId })} />
        <div className="field"><label className="label" htmlFor={`${id}-g`}>Tags (optional, separated by spaces)</label><input id={`${id}-g`} className="input" value={f.tags} onChange={(e) => setF({ ...f, tags: e.target.value })} /></div>
      </div>
      <div className="field"><label className="label" htmlFor={`${id}-t`}>Title</label><input id={`${id}-t`} className="input" value={f.title} maxLength={KNOWLEDGE_LIMITS.titleChars} onChange={(e) => setF({ ...f, title: e.target.value })} /></div>
      {f.kind === 'reference' ? <div className="field"><label className="label" htmlFor={`${id}-u`}>Address</label><input id={`${id}-u`} className="input" inputMode="url" value={f.url} placeholder="https://…" onChange={(e) => setF({ ...f, url: e.target.value })} /></div> : null}
      {f.kind === 'conversation' ? <>
        <div className="field"><label className="label" htmlFor={`${id}-c`}>Conversation</label><select id={`${id}-c`} className="input" value={f.conversationId} onChange={(e) => setF({ ...f, conversationId: e.target.value, messageIds: [] })}><option value="">Choose a conversation</option>{(room?.conversations ?? []).map((c) => <option key={c.conversationId} value={c.conversationId}>{c.title}</option>)}</select></div>
        {messages ? <fieldset className="ckt-fieldset"><legend className="label">Messages to cite</legend>
          {messages.error ? <p className="ckt-error">The messages could not be read: {messages.error}</p> : !messages.list ? <p className="ckt-quiet" role="status">Reading messages…</p> : messages.list.length ? <div className="ckt-pick-list">
            {messages.list.map((m) => <label key={m.messageId} className="ckt-check"><input type="checkbox" checked={f.messageIds.includes(m.messageId)} onChange={(e) => setF({ ...f, messageIds: e.target.checked ? [...f.messageIds, m.messageId] : f.messageIds.filter((x) => x !== m.messageId) })} /> <span className="ckt-clip">{m.body}</span></label>)}
          </div> : <p className="faint tiny">That conversation has no messages here yet.</p>}
        </fieldset> : null}
      </> : null}
      {f.kind === 'document' ? <DocumentPart projectId={projectId} id={id} docId={f.docId ?? ''} range={f.range ?? null} onChange={(docId, range) => setF({ ...f, docId, range })} />
        : <div className="field"><label className="label" htmlFor={`${id}-x`}>{f.kind === 'reference' ? 'Note about it' : f.kind === 'conversation' ? 'The part to keep, in your words or pasted' : 'Text'}</label><textarea id={`${id}-x`} className="textarea" rows={8} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} /><span className="faint tiny">{f.text.length.toLocaleString()} of {KNOWLEDGE_LIMITS.textChars.toLocaleString()} characters</span></div>}
      {problems.length && !done && (f.title || f.text || f.docId) ? <ul className="ckt-problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
      <Outcome outcome={act.outcome} />
    </form>
  </Modal>;
}
