import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, Reply, Send } from 'lucide-react';
import type { ComponentView, QuestionAnswer, QuestionBody } from '@shared/components';
import { managedApi, sessionQuery } from '../managed-api';
import { answerLabels, answerOf, answerReady, pickHint, deliveryWords, lastAnswer, pressFor, replyLabel, replyOutcome, replyRequest, stateWord, type Press, type QuestionPick } from './model';
import type { RendererProps } from './registry';
import { ChoiceRows, QuestionFieldset } from './ChoiceRows';

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** A card's header: what it is, who asked (the agent's own words, never the app's), its state and when it was asked. */
export function CardHead({ kind, agentName, view }: { kind: string; agentName: string; view: Pick<ComponentView, 'state' | 'createdAt'> }) {
  return <header className="cmp-head">
    <span className="cmp-kind">{kind}</span>
    <span className="cmp-src" title={`Written by ${agentName}`}>Asked by {agentName}</span>
    <span className="grow" />
    <time className="cmp-time" dateTime={view.createdAt}>{hhmm(view.createdAt)}</time>
    <span className={`cmp-state s-${view.state}`}>{stateWord(view.state)}</span>
  </header>;
}

/**
 * What was offered, kept with an answered question so a person coming back later sees what was asked: collapsed, every option
 * with its detail, the chosen ones said in words (not by colour alone), and the person's own words when they wrote some.
 */
function OptionsOffered({ body, answer }: { body: QuestionBody; answer?: QuestionAnswer }) {
  const n = body.options.length;
  return <details className="cq-offered">
    <summary>{n} {n === 1 ? 'option' : 'options'} offered</summary>
    <ul className="cq-offered-list">
      {body.options.map((o, i) => { const chosen = !!answer?.choices.includes(i); return <li key={i} className={`cq-offered-item${chosen ? ' chosen' : ''}`}>
        <span className="cq-offered-mark" aria-hidden>{chosen ? <Check size={13} /> : null}</span>
        <span className="cq-option-text"><span className="cq-label">{o.label}{chosen ? <span className="cq-chosen"> · your answer</span> : null}</span>{o.detail ? <span className="cq-detail">{o.detail}</span> : null}</span>
      </li>; })}
      {answer?.other ? <li className="cq-offered-item chosen"><span className="cq-offered-mark" aria-hidden><Check size={13} /></span><span className="cq-option-text"><span className="cq-label">Your own words<span className="cq-chosen"> · your answer</span></span><span className="cq-detail">{answer.other}</span></span></li> : null}
    </ul>
  </details>;
}

/** What a polite live region says about a record: its state and its reply's delivery, in words. */
const spoken = (view: ComponentView) => `Question ${stateWord(view.state).toLowerCase()}${view.delivery ? `, ${deliveryWords(view.delivery.state).words.toLowerCase()}` : ''}.`;

/**
 * A typed question with options (show_question, docs/COMPONENTS.md). Open: the question as the card's heading, the options
 * as rows with a ring (squares where several may be picked), the person's own words as "Something else…" in the same list
 * when the question takes them, and Reply at the foot's right saying what it sends (2026-12-01, slice 2: Beautiful UI's
 * ApprovalCard anatomy, docs/UI-STANDARD.md "Decisions and questions"; one question a card, so no stepper); the reply goes to the agent as the
 * person's own message, through the guarded route Send uses. Answered: what was answered and what became of its message.
 * Each press mints one interaction id and keeps it while the value stays the same, so a double click or a retry after a lost
 * answer is the same interaction to the service.
 */
export function QuestionCard({ view, sessionId, agentName, onView, onPutBackText, blocked, retryHold }: RendererProps) {
  const body = view.body as QuestionBody, id = useId();
  const [pick, setPick] = useState<QuestionPick>({ choices: [], own: false, other: '' });
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(''), [said, setSaid] = useState('');
  const press = useRef<Press | undefined>(undefined), inFlight = useRef(false);
  // state changes are announced once they happen (the first draw is read with the card, not announced)
  const heard = useRef(spoken(view));
  useEffect(() => { const now = spoken(view); if (now !== heard.current) { heard.current = now; setSaid(now); } }, [view]);
  // the Reply button goes once it is answered: focus stays on the card rather than falling back to the page
  const box = useRef<HTMLElement>(null), was = useRef(view.state);
  useEffect(() => {
    const el = box.current, lost = !document.activeElement || document.activeElement === document.body;
    if (was.current === 'open' && view.state !== 'open' && el && (lost || el.contains(document.activeElement))) el.focus({ preventScroll: true });
    was.current = view.state;
  }, [view.state]);
  const send = async (rev: number, p: Press, value: QuestionAnswer) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setProblem('');
    try {
      onView(await managedApi.replyComponent(sessionId, view.id, replyRequest(rev, p, value)));
      sessionQuery(sessionId).refresh();
    } catch (error) {
      const outcome = replyOutcome(error);
      if (!outcome.keepPress) press.current = undefined;
      if (outcome.kind === 'adopt') onView(outcome.view);
      setProblem(outcome.message);
    } finally { inFlight.current = false; setBusy(false); }
  };

  // one section and one live region whatever the state, so the change from open to answered is announced where it was heard
  const frame = (content: ReactNode) => <section ref={box} tabIndex={-1} className={`cmp-card cq dq s-${view.state}`} role="group" aria-label={`Question from ${agentName}, ${stateWord(view.state).toLowerCase()}`}>
    <CardHead kind="Question" agentName={agentName} view={view} />
    {content}
    <div className="sr-only" role="status" aria-live="polite">{said}</div>
  </section>;
  if (view.state !== 'open') {
    const last = lastAnswer(view), d = view.delivery ? deliveryWords(view.delivery.state, retryHold) : undefined;
    return frame(<div className="cmp-body">
      <p className="cq-question">{body.question}</p>
      {last ? <p className="cq-answered"><Check size={14} aria-hidden /><span>You answered: <strong>{answerLabels(body, last.value).join(', ')}</strong></span></p> : <p className="cmp-note">Not answered.</p>}
      {d && view.delivery ? <div className={`cq-delivery t-${d.tone}`}>
        <span className="cq-delivery-word">{d.words}</span>{view.delivery.note ? <span className="cq-delivery-note">{view.delivery.note}</span> : null}{d.explain ? <span className="cq-delivery-note">{d.explain}</span> : null}
        {d.resend && last && !blocked ? <button className="btn sm" disabled={busy} onClick={() => void send(view.rev, { id: last.id, signature: '' }, last.value)}><Send size={13} aria-hidden />{busy ? 'Sending…' : 'Send'}</button> : null}
      </div> : null}
      {d?.resend && last && blocked ? <p className="cmp-note cq-blocked" role="note">{blocked}</p> : null}
      {d?.putBack && last ? <div className="cq-putback">
        <pre className="cq-putback-text">{last.text}</pre>
        <button className="btn ghost sm" onClick={() => onPutBackText(last.text)}>Put back in composer</button>
      </div> : null}
      <OptionsOffered body={body} answer={last?.value} />
      {problem ? <div className="err cmp-problem" role="alert">{problem}</div> : null}
    </div>);
  }

  const answer = answerOf(body, pick), ready = answerReady(body, answer), label = replyLabel(body, answer);
  const toggle = (i: number, on: boolean) => setPick((p) => (body.multiple ? { ...p, choices: on ? [...p.choices, i] : p.choices.filter((c) => c !== i) } : on ? { ...p, choices: [i], own: false } : p));
  const reply = () => {
    if (!ready || inFlight.current) return;
    press.current = pressFor(press.current, answer);
    void send(view.rev, press.current, answer);
  };
  const name = `cq-${id}`;
  // the hint only where it adds a rule the rows do not show ("Pick at least one"); a single choice's rings and its
  // "Something else…" row already say it (slice 2 review, 2026-12-01)
  const hint = body.multiple ? pickHint(body) : '';
  const own = body.allowOther ? { maxLength: 2000, checked: pick.own, text: pick.other, onCheck: (on: boolean) => setPick((p) => ({ ...p, own: on, choices: !body.multiple && on ? [] : p.choices })), onText: (value: string) => setPick((p) => ({ ...p, other: value, ...(value.trim() ? { own: true, choices: body.multiple ? p.choices : [] } : {}) })) } : undefined;
  return frame(<>
    <div className="cmp-body">
      <QuestionFieldset question={body.question} hint={hint} hintId={`${name}-how`} disabled={busy || !!blocked}>
        <ChoiceRows name={name} multiple={body.multiple} options={body.options} checked={(i) => pick.choices.includes(i)} onToggle={toggle} own={own} />
      </QuestionFieldset>
      {problem ? <div className="err cmp-problem" role="alert">{problem}</div> : null}
    </div>
    {blocked ? <div className="cmp-foot"><p className="cmp-note cq-blocked" role="note">{blocked}</p></div> : <div className="cmp-foot dq-foot">
      <p className="cmp-note dq-foot-note" id={`${name}-note`}>Sends a message from you to {agentName}. Nothing else happens.</p>
      <div className="dq-actions"><button className="btn sm primary cq-reply" disabled={!ready || busy} aria-label={busy ? 'Sending your reply' : label} aria-describedby={hint ? `${name}-how ${name}-note` : `${name}-note`} onClick={reply}><Reply size={13} aria-hidden /><span className="cq-reply-text">{busy ? 'Sending…' : label}</span></button></div>
    </div>}
  </>);
}
