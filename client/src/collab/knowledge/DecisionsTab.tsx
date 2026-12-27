import { useId, useMemo, useState } from 'react';
import { Gavel, Link2, Unlink } from 'lucide-react';
import type { DecisionLogView, KnowledgeRef, KnowledgeRefType } from '@shared/collab/knowledge';
import { EmptyState } from '../../components/ui';
import { useShared } from '../../queries/shared';
import { newRequestKey } from '../api';
import { StateTag } from '../ProjectsView';
import { shortId } from '../words';
import { knowledgeApi } from './api';
import { ActorLabel, Outcome, PersonLabel, ProjectBanners, ReadState, actorWords, dateWords, readRefusal, refreshProject, roleCannot, useAction, useMe, type Me } from './common';
import { decisionsQuery, itemsQuery, roomQuery, scopeLabel, scopesOf, tasksQuery } from './data';
import { DECISION_CHANGE_LABEL, DECISION_STATUS_LABEL, REF_TYPE_LABEL } from './words';
import './collab-tabs.css';

/**
 * The shared project's decision log (package P1; BRIEF 10): every decision with its statement and standing, linked to
 * the discussions, proposals, tasks, documents and knowledge it rests on, its full history (superseding adds to it and
 * rewrites nothing), what superseded it or what it superseded, and the items and drafts that cite it. Proposing,
 * accepting and superseding stay the room's; here a person who may discuss links a decision to more of the project.
 */
export function DecisionsTab({ projectId }: { projectId: string }) {
  const me = useMe(projectId);
  const { data, error } = useShared(decisionsQuery(projectId));
  const room = useShared(roomQuery(projectId)).data;
  const scopes = useMemo(() => scopesOf(room), [room]);
  const [status, setStatus] = useState<'all' | 'proposed' | 'accepted' | 'superseded'>('all');
  const [selected, setSelected] = useState<string | null>(null);
  const all = data?.decisions ?? [];
  const list = all.filter((d) => status === 'all' || d.status === status);
  const pick = selected && all.some((d) => d.decisionId === selected) ? selected : list[0]?.decisionId ?? null;
  const decision = all.find((d) => d.decisionId === pick);
  return <section className="ckt" aria-label="Decision log">
    <header className="ckt-head">
      <Gavel size={15} aria-hidden />
      <h3>Decisions</h3>
      <select className="input sm" value={status} onChange={(e) => setStatus(e.target.value as typeof status)} aria-label="Show decisions that are">
        <option value="all">Every decision</option><option value="proposed">Proposed</option><option value="accepted">Accepted</option><option value="superseded">Superseded</option>
      </select>
      <span className="grow" />
      <span className="faint tiny">Decisions are proposed and accepted in the room’s conversation.</span>
    </header>
    <div className="ckt-body">
      <ProjectBanners me={me} partial={room?.history === 'partial'} />
      <div className="ckt-split">
        <div className="ckt-list-col">
          <ReadState what="the decision log" loading={!data && !error} error={!data ? readRefusal(error) ?? error ?? null : null} onRetry={() => decisionsQuery(projectId).refresh()}>
            {data ? <DecisionList decisions={list} people={me} selected={pick} onSelect={setSelected} empty={!all.length} /> : null}
            {data && error ? <p className="ckt-stale" role="status">Showing what was read last: {error}</p> : null}
          </ReadState>
        </div>
        <div className="ckt-detail-col">
          {decision ? <DecisionDetailLoader key={decision.decisionId} projectId={projectId} decision={decision} all={all} me={me} scopeText={scopeLabel(scopes, decision.scopeId)} onOpen={setSelected} /> : null}
        </div>
      </div>
    </div>
  </section>;
}

export function DecisionList({ decisions, people, selected, onSelect, empty }: { decisions: readonly DecisionLogView[]; people: Pick<Me, 'people'>; selected: string | null; onSelect: (id: string) => void; empty: boolean }) {
  if (empty) return <EmptyState title="No decisions yet">A decision is proposed in the room’s conversation and accepted by whoever the room allows. Each one is kept here with what it was linked to and its full history.</EmptyState>;
  if (!decisions.length) return <p className="ckt-quiet">No decision is in that state.</p>;
  return <ul className="ckt-list" aria-label="Decisions">
    {decisions.map((d) => <li key={d.decisionId}>
      <button className={`ckt-row${d.decisionId === selected ? ' on' : ''}${d.status === 'superseded' ? ' muted' : ''}`} aria-current={d.decisionId === selected ? 'true' : undefined} onClick={() => onSelect(d.decisionId)}>
        <span className="ckt-row-head"><b className="ckt-clip2">{d.statement}</b></span>
        <span className="ckt-row-meta"><StateTag tone={d.status === 'accepted' ? 'ok' : d.status === 'superseded' ? 'idle' : 'busy'} label={DECISION_STATUS_LABEL[d.status]} /><span>{actorWords(d.proposedBy, people.people)}</span>{d.citedBy.length ? <span>{`cited by ${d.citedBy.length}`}</span> : null}</span>
      </button>
    </li>)}
  </ul>;
}

/** What a link names, in words: a title this PC knows (items, decisions, tasks, conversations), else its kind and short id. */
function useRefTitles(projectId: string, all: readonly DecisionLogView[]) {
  const items = useShared(itemsQuery(projectId)).data?.items;
  const tasks = useShared(tasksQuery(projectId)).data?.tasks;
  const room = useShared(roomQuery(projectId)).data;
  return useMemo(() => {
    const m = new Map<string, string>();
    for (const i of items ?? []) m.set(`item:${i.itemId}`, i.title);
    for (const t of tasks ?? []) m.set(`task:${t.taskId}`, t.title);
    for (const c of room?.conversations ?? []) m.set(`conversation:${c.conversationId}`, c.title);
    for (const d of all) m.set(`decision:${d.decisionId}`, d.statement.slice(0, 140));
    return m;
  }, [items, tasks, room, all]);
}

type DetailProps = { projectId: string; decision: DecisionLogView; all: readonly DecisionLogView[]; me: Me; scopeText: string; onOpen: (id: string) => void };
function DecisionDetailLoader(p: DetailProps) { return <DecisionDetail {...p} titles={useRefTitles(p.projectId, p.all)} />; }

export function DecisionDetail({ projectId, decision: d, all, me, scopeText, onOpen, titles }: DetailProps & { titles: ReadonlyMap<string, string> }) {
  const act = useAction();
  const [adding, setAdding] = useState(false);
  const title = (type: string, id: string) => titles.get(`${type}:${id}`) ?? `${REF_TYPE_LABEL[type as KnowledgeRefType] ?? type} ${shortId(id.split(':').pop() ?? id)}`;
  const unlink = (ref: KnowledgeRef) => act.run(`unlink ${ref.id}`, () => knowledgeApi.link(projectId, d.decisionId, [ref], false, newRequestKey()), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; });
  const statementOf = (id: string) => all.find((x) => x.decisionId === id)?.statement;
  return <div className="ckt-detail">
    <article className="ckt-card" aria-label="Decision">
      <p className="ckt-marks"><StateTag tone={d.status === 'accepted' ? 'ok' : d.status === 'superseded' ? 'idle' : 'busy'} label={DECISION_STATUS_LABEL[d.status]} /><span className="faint">{scopeText}</span></p>
      <div className={`ckt-statement${d.status === 'superseded' ? ' muted' : ''}`}>{d.statement}</div>
      {d.supersededBy ? <div className="ckt-note-box" role="note"><b>Superseded by</b> <button className="linkish" onClick={() => onOpen(d.supersededBy!)}>{statementOf(d.supersededBy) ?? `decision ${shortId(d.supersededBy.split(':').pop())}`}</button><p className="faint tiny">It is kept as it was, with its acceptance and history. Only the mark is added.</p></div> : null}
      {d.supersedes.length ? <p><b>Supersedes</b> {d.supersedes.map((s) => <button key={s} className="linkish" onClick={() => onOpen(s)}>{statementOf(s)?.slice(0, 90) ?? `decision ${shortId(s.split(':').pop())}`}</button>)}</p> : null}
      <dl className="sy-dl">
        <dt>Proposed by</dt><dd><ActorLabel actor={d.proposedBy} people={me.people} /></dd>
        <dt>Accepted</dt><dd>{d.acceptedBy ? <><PersonLabel personId={d.acceptedBy} people={me.people} /> <span className="faint">{dateWords(d.acceptedAt)}</span></> : 'Not yet'}</dd>
        <dt>Revision</dt><dd>{`r${d.revision}`}</dd>
      </dl>
    </article>
    <aside className="ckt-side">
      <section className="ckt-card" aria-label="Linked to">
        <h4>Linked to</h4>
        {d.links.length ? <ul className="ckt-links">{d.links.map((l) => <li key={`${l.type}:${l.id}:${l.from}`}>
          <span className="ckt-link-type">{REF_TYPE_LABEL[l.type]}</span>
          {l.type === 'decision' ? <button className="linkish" onClick={() => onOpen(l.id)}>{title(l.type, l.id)}</button> : <span className="ckt-clip">{title(l.type, l.id)}</span>}
          <span className="faint tiny">{l.from === 'proposal' ? 'from its proposal' : 'linked later'}</span>
          {l.from === 'link' && me.can('discuss') ? <button className="btn sm ghost ckt-icon-btn" disabled={!!act.busy} aria-label={`Unlink ${title(l.type, l.id)}`} onClick={() => void unlink({ type: l.type, id: l.id } as KnowledgeRef)}><Unlink size={11} aria-hidden /></button> : null}
        </li>)}</ul> : <p className="faint tiny">Not linked to anything yet.</p>}
        {adding ? <LinkForm projectId={projectId} decision={d} all={all} onDone={() => setAdding(false)} /> : me.can('discuss') ? <div className="tl-row"><button className="btn sm" onClick={() => setAdding(true)}><Link2 size={12} aria-hidden /> Link to…</button></div> : <p className="faint tiny">{roleCannot(me.role, 'link decisions')}</p>}
        <Outcome outcome={act.outcome} />
      </section>
      <section className="ckt-card" aria-label="Cited by">
        <h4>Cited by</h4>
        {d.citedBy.length ? <ul className="ckt-links">{d.citedBy.map((c) => <li key={`${c.kind}:${c.id}`}><span className="ckt-link-type">{c.kind === 'item' ? 'Knowledge item' : 'Draft'}</span><span className="ckt-clip">{c.title}</span></li>)}</ul> : <p className="faint tiny">No item or draft on this PC cites it.</p>}
      </section>
      <section className="ckt-card" aria-label="History">
        <h4>History</h4>
        <ol className="ckt-timeline">{d.history.map((h, i) => <li key={i}><b>{DECISION_CHANGE_LABEL[h.change]}</b> <span className="faint">by</span> <ActorLabel actor={h.by} people={me.people} />{h.detail ? <span className="faint"> · {h.detail}</span> : null}<span className="faint"> · r{h.revision} · {dateWords(h.at)}</span></li>)}</ol>
        <p className="faint tiny">In the order the project accepted each change. The times are each author’s clock.</p>
      </section>
    </aside>
  </div>;
}

const LINKABLE: Array<{ type: 'conversation' | 'task' | 'item' | 'decision'; label: string }> = [
  { type: 'conversation', label: 'A conversation' }, { type: 'task', label: 'A task' }, { type: 'item', label: 'A knowledge item' }, { type: 'decision', label: 'Another decision' },
];

function LinkForm({ projectId, decision, all, onDone }: { projectId: string; decision: DecisionLogView; all: readonly DecisionLogView[]; onDone: () => void }) {
  const [type, setType] = useState<(typeof LINKABLE)[number]['type']>('conversation');
  const [target, setTarget] = useState('');
  const items = useShared(itemsQuery(projectId)).data?.items.filter((i) => i.status === 'active') ?? [];
  const tasks = useShared(tasksQuery(projectId)).data?.tasks ?? [];
  const room = useShared(roomQuery(projectId)).data;
  const act = useAction();
  const id = useId();
  const linked = new Set(decision.links.map((l) => `${l.type}:${l.id}`));
  const options = (type === 'conversation' ? (room?.conversations ?? []).map((c) => ({ id: c.conversationId, label: c.title }))
    : type === 'task' ? tasks.map((t) => ({ id: t.taskId, label: t.title }))
      : type === 'item' ? items.map((i) => ({ id: i.itemId, label: i.title }))
        : all.filter((x) => x.decisionId !== decision.decisionId).map((x) => ({ id: x.decisionId, label: x.statement.slice(0, 120) }))).filter((o) => !linked.has(`${type}:${o.id}`));
  const submit = async () => {
    const r = await act.run('link', () => knowledgeApi.link(projectId, decision.decisionId, [{ type, id: target } as KnowledgeRef], true, newRequestKey()), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; });
    if (r && r.durability === 'accepted') onDone();
  };
  return <div className="ckt-form" role="group" aria-label="Link the decision">
    <div className="ckt-form-grid">
      <div className="field"><label className="label" htmlFor={`${id}-ty`}>Link to</label><select id={`${id}-ty`} className="input" value={type} onChange={(e) => { setType(e.target.value as typeof type); setTarget(''); }}>{LINKABLE.map((l) => <option key={l.type} value={l.type}>{l.label}</option>)}</select></div>
      <div className="field"><label className="label" htmlFor={`${id}-tg`}>Which</label><select id={`${id}-tg`} className="input" value={target} onChange={(e) => setTarget(e.target.value)}><option value="">{options.length ? 'Choose…' : 'Nothing to link'}</option>{options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select></div>
    </div>
    <Outcome outcome={act.outcome} />
    <div className="tl-row"><button className="btn sm primary" disabled={!target || !!act.busy} onClick={() => void submit()}>{act.busy ? 'Linking…' : 'Link'}</button><button className="btn sm ghost" onClick={onDone}>Cancel</button></div>
  </div>;
}
