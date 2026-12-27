import { useId, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { ROOM_LIMITS, type RoomDecisionView } from '@shared/collab/room';
import { Modal } from '../../components/ui';
import { newRequestKey } from '../api';
import { StateTag } from '../ProjectsView';
import { roomApi, type DecisionWritten, type DecisionsPage } from './api';
import { refreshRoom } from './data';
import { runChange } from './flows';
import { DECISION_STATUS_TONE, DECISION_STATUS_WORDS, WRITTEN_WORDS, agentId, mayDecide, mayDiscuss, personLabel, timeWords, type ChangeState, type RoomProblem, type ScopeChoice } from './model';
import { ChangeLine, TextBody, onRowsKeyDown } from './parts';
import type { RoomCtx } from './RoomTab';

/**
 * The room's decision log (package 3E): proposals, the accepted ones and what superseded them. Superseding keeps both
 * decisions, each with its own statement and acceptance: history is never rewritten. Who may accept and supersede
 * follows the room's setting; the host checks it again.
 */

const proposer = (ctx: RoomCtx, d: RoomDecisionView) => (d.proposedBy.agent ? `${ctx.dir.agents.get(agentId(d.proposedBy.agent))?.label ?? 'An agent'} (${personLabel(ctx.dir, d.proposedBy.personId)}’s agent)` : personLabel(ctx.dir, d.proposedBy.personId));

export function DecisionList({ ctx, page, selected, onSelect, onNew }: { ctx: RoomCtx; page: DecisionsPage; selected: string | null; onSelect: (id: string) => void; onNew: () => void }) {
  const canPropose = mayDiscuss(ctx.role);
  // newest first: the log reads from what was decided last
  const shown = [...page.decisions].reverse();
  return <section className="rm-list-view" aria-label="Decisions">
    <header className="rm-conv-head">
      <h4>Decisions</h4>
      <span className="faint tiny">{ctx.settings?.decisionsBy === 'owners' ? 'Owners accept decisions' : 'Owners and maintainers accept decisions'}</span>
      <span className="grow" />
      {canPropose ? <button className="btn sm primary" onClick={onNew}><Plus size={12} aria-hidden /> Propose a decision…</button> : null}
    </header>
    <div className="rm-scroll">
      {shown.length ? <ul className="rm-rows" onKeyDown={onRowsKeyDown} aria-label="Decisions, newest first">
        {shown.map((d) => <li key={d.decisionId}>
          <button data-row className={`rm-row${d.decisionId === selected ? ' on' : ''}${d.status === 'superseded' ? ' old' : ''}`} aria-current={d.decisionId === selected ? 'true' : undefined} onClick={() => onSelect(d.decisionId)}>
            <span className="rm-row-head"><span className="rm-row-text">{d.statement}</span><span className="grow" /><StateTag tone={DECISION_STATUS_TONE[d.status]} label={DECISION_STATUS_WORDS[d.status]} /></span>
            <span className="rm-row-meta">
              <span>{`Proposed by ${proposer(ctx, d)}, ${timeWords(d.at)}`}</span>
              {d.acceptedBy ? <span>{`Accepted by ${personLabel(ctx.dir, d.acceptedBy)}`}</span> : null}
              {d.supersededBy ? <span>Superseded by a later decision</span> : null}
            </span>
          </button>
        </li>)}
      </ul> : <div className="rm-empty"><b>No decisions yet</b>
        <p className="faint">{canPropose ? 'A decision records what the project settled and who accepted it. Propose one. An owner or maintainer accepts it.' : 'Decisions the project’s members record show here.'}</p>
        {canPropose ? <div className="tl-row"><button className="btn sm" onClick={onNew}><Plus size={12} aria-hidden /> Propose a decision…</button></div> : null}
      </div>}
    </div>
  </section>;
}

export function DecisionDetail({ ctx, decision, decisions, onSelect, onClose }: { ctx: RoomCtx; decision: RoomDecisionView; decisions: readonly RoomDecisionView[]; onSelect: (id: string) => void; onClose: () => void }) {
  const uid = useId();
  const [current, setCurrent] = useState<RoomDecisionView | null>(null);
  const [change, setChange] = useState<ChangeState | null>(null);
  const [again, setAgain] = useState<(() => void) | null>(null);
  const d = current && current.decisionId === decision.decisionId && current.revision > decision.revision ? current : decision;
  const others = decisions.filter((x) => x.decisionId !== d.decisionId && x.status === 'accepted');
  const [by, setBy] = useState('');
  const decide = mayDecide(ctx.role, ctx.settings);
  const busy = change?.step === 'sending';
  const act = (what: string, work: (key: string) => Promise<DecisionWritten>) => {
    const key = newRequestKey();
    const go = async () => {
      setAgain(null);
      const r = await runChange(what, () => work(key), setChange);
      if (r.ok && r.answer.current) setCurrent(r.answer.current);
      if (!r.ok && (r.problem.kind === 'disconnected' || r.problem.kind === 'failed')) setAgain(() => () => void go());
      refreshRoom(ctx.projectId, { decisions: true });
    };
    void go();
  };
  const named = (id: string) => decisions.find((x) => x.decisionId === id);
  return <section className="rm-detail" aria-labelledby={`${uid}-title`}>
    <header className="rm-conv-head">
      <h4 id={`${uid}-title`} tabIndex={-1}>Decision</h4>
      <span className="grow" />
      <button className="btn sm ghost" onClick={onClose}>Close</button>
    </header>
    <div className="rm-scroll rm-detail-body">
      <p className="rm-detail-tags"><StateTag tone={DECISION_STATUS_TONE[d.status]} label={DECISION_STATUS_WORDS[d.status]} /></p>
      <div className="rm-detail-text rm-statement"><TextBody text={d.statement} /></div>
      <dl className="sy-dl">
        <dt>Proposed</dt><dd>{`${proposer(ctx, d)}, ${timeWords(d.at)}`}</dd>
        <dt>Accepted</dt><dd>{d.acceptedBy ? `${personLabel(ctx.dir, d.acceptedBy)}${d.acceptedAt ? `, ${timeWords(d.acceptedAt)}` : ''}` : 'Not yet'}</dd>
        {d.supersededBy ? <><dt>Superseded by</dt><dd><button className="btn sm ghost rm-link" onClick={() => onSelect(d.supersededBy!)}>{named(d.supersededBy)?.statement.slice(0, 90) ?? 'A decision you cannot see here'}</button></dd></> : null}
        {d.supersedes.length ? <><dt>Supersedes</dt><dd>{d.supersedes.map((id) => <button key={id} className="btn sm ghost rm-link" onClick={() => onSelect(id)}>{named(id)?.statement.slice(0, 90) ?? 'A decision you cannot see here'}</button>)}</dd></> : null}
      </dl>
      {decide ? <div className="rm-actions" aria-label="Decide">
        {d.status === 'proposed' ? <div className="tl-row"><button className="btn sm primary" disabled={busy} onClick={() => act('Accept', (key) => roomApi.accept(ctx.projectId, d.decisionId, key))}>Accept it</button><span className="faint tiny">Accepting records you as the one who accepted it.</span></div> : null}
        {d.status === 'accepted' ? (others.length ? <div className="rm-act">
          <label className="label" htmlFor={`${uid}-by`}>Superseded by</label>
          <select id={`${uid}-by`} className="input" value={by} onChange={(e) => setBy(e.target.value)}>
            <option value="">Choose a later accepted decision</option>
            {others.map((x) => <option key={x.decisionId} value={x.decisionId}>{x.statement.slice(0, 80)}</option>)}
          </select>
          <button className="btn sm" disabled={busy || !by} onClick={() => act('Supersede', (key) => roomApi.supersede(ctx.projectId, d.decisionId, by, key))}>Mark it superseded</button>
        </div> : <p className="faint tiny">To supersede it, accept the decision that replaces it first. Both are kept.</p>) : null}
        <ChangeLine state={change} onDismiss={() => { setChange(null); setAgain(null); }} />
        {again ? <div className="tl-row"><button className="btn sm" onClick={again}>Try again</button></div> : null}
      </div> : d.status !== 'superseded' ? <p className="faint tiny">{ctx.settings?.decisionsBy === 'owners' ? 'Only owners accept and supersede decisions in this room.' : 'Owners and maintainers accept and supersede decisions in this room.'}</p> : null}
    </div>
  </section>;
}

/** A new proposal. One request key per dialog: proposing again after a lost answer makes one decision. */
export function ProposeDialog({ ctx, scopes, onClose, onDone }: { ctx: RoomCtx; scopes: ScopeChoice[]; onClose: () => void; onDone: (id: string) => void }) {
  const uid = useId();
  const key = useRef(newRequestKey());
  const [statement, setStatement] = useState('');
  const [scopeId, setScope] = useState(scopes[0]?.scopeId ?? 'project');
  const [change, setChange] = useState<ChangeState | null>(null);
  const [problem, setProblem] = useState<RoomProblem | null>(null);
  const ok = statement.trim().length > 0 && statement.length <= ROOM_LIMITS.statementChars;
  const busy = change?.step === 'sending';
  const done = change?.step === 'answered' && change.durability !== 'accepted';
  const submit = async () => {
    if (!ok || busy) return;
    setProblem(null);
    const r = await runChange('Proposal', () => roomApi.propose(ctx.projectId, { scopeId, statement: statement.trim(), links: [], requestKey: key.current }), setChange);
    refreshRoom(ctx.projectId, { decisions: true });
    if (r.ok) { if (r.answer.durability === 'accepted') onDone(r.answer.decisionId); } else setProblem(r.problem);
  };
  return <Modal title="Propose a decision" onClose={onClose} footer={<>
    <span className="grow" />
    <button className="btn ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>
    {done ? null : <button className="btn primary" disabled={!ok || busy} onClick={() => void submit()}>{busy ? 'Sending…' : 'Propose it'}</button>}
  </>}>
    <form className="shp-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="field"><label className="label" htmlFor={`${uid}-s`}>What is decided</label><textarea id={`${uid}-s`} className="textarea" rows={5} value={statement} onChange={(e) => setStatement(e.target.value)} />
        <p className="tiny faint">{`One clear statement, at most ${ROOM_LIMITS.statementChars} characters. It is recorded as proposed by you. An owner${ctx.settings?.decisionsBy === 'owners' ? '' : ' or maintainer'} accepts it.`}</p></div>
      {scopes.length > 1 ? <div className="field"><label className="label" htmlFor={`${uid}-w`}>Who sees it</label><select id={`${uid}-w`} className="input" value={scopeId} onChange={(e) => setScope(e.target.value)}>{scopes.map((s) => <option key={s.scopeId} value={s.scopeId}>{s.label}</option>)}</select></div> : null}
      <button type="submit" hidden aria-hidden tabIndex={-1} />
    </form>
    {problem ? <p className="rm-note bad" role="alert">{problem.message}{problem.next ? ` ${problem.next}` : ''}</p> : null}
    {change && change.step === 'answered' ? <p className="faint" role="status">{`${WRITTEN_WORDS[change.durability].label}.${change.durability !== 'accepted' ? ' It shows in the log once the host accepts it.' : ''}`}</p> : busy ? <p className="faint" role="status">Sending…</p> : null}
  </Modal>;
}
