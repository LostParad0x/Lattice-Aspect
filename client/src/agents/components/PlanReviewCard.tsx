import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronRight, Send } from 'lucide-react';
import { planSummary, type PlanDecision } from '@shared/components-plan';
import { StepRing, type StepRingState } from '../../ui/StepRing';
import { managedApi, sessionQuery } from '../managed-api';
import { CardHead } from './QuestionCard';
import { ChoiceRows, QuestionFieldset } from './ChoiceRows';
import { deliveryWords, newInteractionId, stateWord } from './model';
import { heldPress, pressAnswered } from './studio-model';
import type { RendererProps } from './registry';
import { CHOICE_WORD, DECISION_WORD, GRANTS_NOTHING, PLAN_REVIEW_LIMITS as L, approveRest, earlierWords, freshPick, lastReview, pickStep, readiness, replacedWords, reviewCall, reviewOf, reviewOutcome, type PlanPick, type PlanView } from './plan-model';

const DECISIONS: readonly PlanDecision[] = ['approve', 'hold', 'note'];
/** A step's ring (2026-12-01, slice 2: Beautiful UI's TaskRows ring): Approved in the ok signal, Held in the warn signal,
 * Neither in the strong line, undecided as a hairline; always beside the decision's words. */
const ringOf = (d?: PlanDecision): StepRingState => (d === 'approve' ? 'ok' : d === 'hold' ? 'warn' : d === 'note' ? 'done' : 'todo');

export interface PlanReviewFaceProps {
  view: PlanView;
  agentName: string;
  /** Groups each step's radios (`<name>-s<i>`): the card's useId, or a fixed name where nothing else draws one. */
  name: string;
  pick: PlanPick;
  busy?: boolean;
  problem?: string;
  said?: string;
  /** Why nothing can be sent from this conversation now (archived, held by another front end): read only, with this. */
  blocked?: string;
  /** Its answer's held message is one the conversation's Retry takes. */
  retryHold?: boolean;
  onDecide?: (step: number, decision: PlanDecision) => void;
  onStepNote?: (step: number, note: string) => void;
  onOpenNote?: (step: number) => void;
  onNote?: (note: string) => void;
  onApproveRest?: () => void;
  onSend?: () => void;
  /** Send again: the review saved and not sent, the same press. */
  onResend?: () => void;
  onPutBackText?: (text: string) => void;
  /** The newer plan that replaced this one: brings its row into view. */
  onShowNewer?: (componentId: string) => void;
}

/**
 * A plan review (Phase 2, component 3, WP3, 2026-11-25; docs/COMPONENTS.md "Plan review"), drawn from its props alone: the
 * agent's plan in its own words, each step a numbered row with its own group of three real radios (Approve, Hold, Neither)
 * and a note, a general note, Approve the rest (which sends nothing), and Send review, the one accent button, usable only
 * when every step is decided and every Neither step has its note, with the room left in the reply said before it.
 * Approving agrees with the plan and grants nothing. Nothing is ever preselected; a step approved in an earlier review is
 * only noted. Answered: the review, readable. Replaced: the newer plan's link, no controls.
 * Since 2026-12-01 (slice 2, docs/UI-STANDARD.md "Decisions and questions"): the question is the heading, each step's
 * number sits in a small ring (Beautiful UI's TaskRows ring) taking its decision's signal, a step with a detail opens to it,
 * and the foot has why Send review waits at the left and the actions at the right.
 */
export function PlanReviewFace(p: PlanReviewFaceProps) {
  const { view, pick } = p, body = view.body, last = lastReview(view);
  const frame = (content: ReactNode) => <section className={`cmp-card pr dq s-${view.state}`} role="group" aria-label={`Plan review from ${p.agentName}, ${stateWord(view.state).toLowerCase()}`}>
    <CardHead kind="Plan review" agentName={p.agentName} view={view} />
    {content}
    <p className="sr-only">{view.speech}</p>
    <div className="sr-only" role="status" aria-live="polite">{p.said ?? ''}</div>
  </section>;
  // the plan and its steps are the agent's words (as the question's are), the card's frame and controls Lattice's
  const agentWords = <p className="pr-from">The plan and its steps, in {p.agentName}&apos;s words</p>;

  if (view.state === 'superseded') {
    return frame(<div className="cmp-body">
      {agentWords}
      <p className="cq-question">{body.question}</p>
      <ol className="pr-steps pr-read">{body.steps.map((s, i) => <li key={i} className="pr-step"><StepRing n={i + 1} className="pr-n" /><span className="cq-option-text"><span className="cq-label">{s.label}</span>{s.detail ? <span className="cq-detail">{s.detail}</span> : null}</span></li>)}</ol>
      <p className="pr-replaced" role="note">{replacedWords(view.supersededBy)} {view.supersededBy ? <button type="button" className="btn ghost sm" onClick={() => p.onShowNewer?.(view.supersededBy!)}>Show the newer plan</button> : null}</p>
      {p.problem ? <div className="err cmp-problem" role="alert">{p.problem}</div> : null}
    </div>);
  }
  if (view.state !== 'open') {
    const d = view.delivery ? deliveryWords(view.delivery.state, p.retryHold) : undefined;
    return frame(<div className="cmp-body">
      {agentWords}
      <p className="cq-question">{body.question}</p>
      {last ? <p className="cq-answered"><Check size={14} aria-hidden /><span>You reviewed it: <strong>{planSummary(last.value)}</strong>.</span></p> : <p className="cmp-note">Not reviewed.</p>}
      <ol className="pr-steps pr-read">{body.steps.map((s, i) => { const r = last?.value.steps[i]; return <li key={i} className="pr-step">
        <StepRing n={i + 1} state={ringOf(r?.decision)} className="pr-n" />
        <span className="cq-option-text">
          <span className="cq-label">{s.label}{r ? <span className={`pr-chip d-${r.decision}`}>{DECISION_WORD[r.decision]}</span> : null}</span>
          {s.detail ? <span className="cq-detail">{s.detail}</span> : null}
          {r?.note ? <span className="pr-note-read">Your note: {r.note}</span> : null}
        </span>
      </li>; })}</ol>
      {last?.value.note ? <p className="pr-note-read">Your note on the plan: {last.value.note}</p> : null}
      {d && view.delivery ? <div className={`cq-delivery t-${d.tone}`}>
        <span className="cq-delivery-word">{d.words}</span>{view.delivery.note ? <span className="cq-delivery-note">{view.delivery.note}</span> : null}{d.explain ? <span className="cq-delivery-note">{d.explain}</span> : null}
        {d.resend && last && !p.blocked ? <button type="button" className="btn sm" disabled={p.busy} onClick={p.onResend}><Send size={13} aria-hidden />{p.busy ? 'Sending…' : 'Send'}</button> : null}
      </div> : null}
      {d?.putBack && last ? <div className="cq-putback"><pre className="cq-putback-text">{last.text}</pre><button type="button" className="btn ghost sm" onClick={() => p.onPutBackText?.(last.text)}>Put back in composer</button></div> : null}
      {p.problem ? <div className="err cmp-problem" role="alert">{p.problem}</div> : null}
    </div>);
  }

  const ready = readiness(pick), locked = !!p.busy || !!p.blocked, undecided = pick.steps.some((s) => !s.decision);
  return frame(<>
    <div className="cmp-body">
      {agentWords}
      <QuestionFieldset question={body.question} hint="Approve or hold each step, or choose Neither (neither approved nor held) and say why in a note. Nothing is chosen for you." hintId={`${p.name}-how`} disabled={locked}>
        <ol className="pr-steps">{body.steps.map((s, i) => {
          const sp = pick.steps[i]!, before = earlierWords(body, i), noteId = `${p.name}-s${i}-note`;
          return <li key={i} className={`pr-step${sp.decision ? ` d-${sp.decision}` : ''}`}>
            <fieldset className="pr-step-set" aria-describedby={s.detail ? `${p.name}-s${i}-detail` : undefined}>
              {/* the group's name for a screen reader; the same words are drawn beside the choices (pr-step-main) */}
              <legend className="sr-only">Step {i + 1}: {s.label}</legend>
              <div className="pr-step-grid">
                {/* the step's words; one with a detail opens to it (its words are read to a screen reader by the
                    group's legend and description, so only the opener's own name is spoken here) */}
                <div className="pr-step-main">
                  {s.detail ? <details className="pr-step-more">
                    <summary className="pr-step-label"><StepRing n={i + 1} state={ringOf(sp.decision)} className="pr-n" /><span className="cq-label" aria-hidden>{s.label}</span><span className="sr-only">Detail of step {i + 1}</span><ChevronRight size={13} className="pr-step-chev" aria-hidden /></summary>
                    <p className="cq-detail" aria-hidden>{s.detail}</p>
                  </details> : <p className="pr-step-label" aria-hidden><StepRing n={i + 1} state={ringOf(sp.decision)} className="pr-n" /><span className="cq-label">{s.label}</span></p>}
                </div>
                <div className="pr-step-side">
                  <div className="pr-choices"><ChoiceRows name={`${p.name}-s${i}`} multiple={false} options={DECISIONS.map((d) => ({ label: CHOICE_WORD[d] }))} checked={(o) => sp.decision === DECISIONS[o]} onToggle={(o, on) => { if (on) p.onDecide?.(i, DECISIONS[o]!); }} /></div>
                  {sp.noteOpen || sp.note ? null : <button type="button" className="btn ghost sm pr-add-note" onClick={() => p.onOpenNote?.(i)}>Add a note</button>}
                </div>
              </div>
              {s.detail ? <p className="sr-only" id={`${p.name}-s${i}-detail`}>{s.detail}</p> : null}
              {before ? <p className="pr-earlier">{before}</p> : null}
              {sp.noteOpen || sp.note ? <div className="pr-note">
                <label className="pr-note-label" htmlFor={noteId}>{sp.decision === 'note' ? 'Your note (Neither needs one: say why)' : 'Your note'}</label>
                <textarea id={noteId} className="cq-other" rows={2} maxLength={L.stepNote} value={sp.note} placeholder="Write your note…" onChange={(e) => p.onStepNote?.(i, e.currentTarget.value)} />
              </div> : null}
            </fieldset>
          </li>;
        })}</ol>
        <div className="pr-general">
          <label className="pr-note-label" htmlFor={`${p.name}-note`}>A note on the whole plan (optional)</label>
          <textarea id={`${p.name}-note`} className="cq-other" rows={2} maxLength={L.note} value={pick.note} placeholder="Write a note for the agent…" onChange={(e) => p.onNote?.(e.currentTarget.value)} />
        </div>
      </QuestionFieldset>
      {p.problem ? <div className="err cmp-problem" role="alert">{p.problem}</div> : null}
    </div>
    {p.blocked ? <div className="cmp-foot"><p className="cmp-note cq-blocked" role="note">{p.blocked}</p></div> : <div className="cmp-foot pr-foot dq-foot">
      <p className="cmp-note dq-foot-note" id={`${p.name}-why`}>{ready.why ?? 'Ready to send.'}</p>
      <div className="pr-actions dq-actions">
        <button type="button" className="btn ghost sm" disabled={!undecided || locked} onClick={p.onApproveRest}>Approve the rest</button>
        <button type="button" className="btn sm primary pr-send" disabled={!ready.ready || locked} aria-describedby={`${p.name}-why ${p.name}-grants`} onClick={p.onSend}><Send size={13} aria-hidden />{p.busy ? 'Sending…' : 'Send review'}</button>
      </div>
      <p className="cmp-note pr-grants dq-foot-line" id={`${p.name}-grants`}>{GRANTS_NOTHING}</p>
    </div>}
  </>);
}

/**
 * The plan review card: holds what the person picked, one press id until the service answered that press (a retry after a
 * lost answer is the same press, whatever the revision does), and sends the review through the reply route as the person's
 * own message. No clock, no poll.
 */
export function PlanReviewCard({ view: raw, sessionId, agentName, onView, onPutBackText, blocked, retryHold }: RendererProps) {
  const view = raw as PlanView, name = `pr-${useId()}`;
  const [pick, setPick] = useState<PlanPick>(() => freshPick(view.body)), [busy, setBusy] = useState(false), [problem, setProblem] = useState(''), [said, setSaid] = useState('');
  const held = useRef<Record<string, string>>({}), inFlight = useRef(false);
  const heard = useRef(view.state);
  useEffect(() => { if (view.state !== heard.current) { heard.current = view.state; setSaid(`Plan review ${stateWord(view.state).toLowerCase()}.`); } }, [view.state]);
  const send = async (value: ReturnType<typeof reviewOf>, id?: string) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setProblem('');
    const press = id ? { id, held: held.current } : heldPress(held.current, 'review', newInteractionId);
    held.current = press.held;
    try { onView(await managedApi.replyComponent(sessionId, view.id, reviewCall(view, value, press.id))); held.current = pressAnswered(held.current, 'review'); sessionQuery(sessionId).refresh(); }
    catch (error) { const out = reviewOutcome(error); if (!out.keepPress) held.current = pressAnswered(held.current, 'review'); if (out.view) onView(out.view); setProblem(out.message); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const last = lastReview(view);
  const showNewer = (id: string) => { document.querySelector(`[data-component="${id}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); };
  return <PlanReviewFace view={view} agentName={agentName} name={name} pick={pick} busy={busy} problem={problem} said={said} blocked={blocked} retryHold={retryHold}
    onDecide={(i, d) => setPick((x) => pickStep(x, i, { decision: d }))} onStepNote={(i, n) => setPick((x) => pickStep(x, i, { note: n }))} onOpenNote={(i) => setPick((x) => pickStep(x, i, { noteOpen: true }))}
    onNote={(n) => setPick((x) => ({ ...x, note: n }))} onApproveRest={() => setPick(approveRest)} onSend={() => { if (readiness(pick).ready) void send(reviewOf(pick)); }}
    onResend={() => { if (last) void send(last.value, last.id); }} onPutBackText={onPutBackText} onShowNewer={showNewer} />;
}
