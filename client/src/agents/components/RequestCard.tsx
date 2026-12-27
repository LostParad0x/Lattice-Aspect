import { useEffect, useId, useRef, useState } from 'react';
import type { PendingRequest, RuntimeAnswer, RuntimeQuestion } from '@shared/unified';
import { Modal } from '../../components/ui';
import { managedApi } from '../managed-api';
import { reducedMotion, useEasedHeight } from '../../ui/motion';
import { markedRequestText } from './RequestText';
import { RequestFace } from './RequestFace';
import { hasInvisibleText, visibleRequestText, announcement, autoAdvance, changed, picksOf, stepOf, submitAnswer, type CardPicks, type CardStep, type PickChange } from './request-model';

/** Never abbreviate an approval target. Structured edits and warnings need the full card. */
export function waitingApproval(r: PendingRequest) {
  const p = r.parts;
  const approval = r.kind === 'approval' && !r.questions.length && r.state === 'pending';
  const words = [r.title, p?.about, p?.command, p?.file, r.detail, r.scope].filter(Boolean);
  const original = [...new Set(words)].join(' · ');
  const summary = visibleRequestText(original);
  const needsCard = p?.cut || p?.changes?.length || p?.content !== undefined || p?.notes?.length || r.historyProjection;
  return {
    summary, original, approval,
    once: approval && !!summary.trim() && !needsCard && !hasInvisibleText(original) && r.decisions.includes('allow-once'),
    deny: approval && r.decisions.includes('deny'),
  };
}

// Recheck synchronously when pressed as well. A resize can precede the observer's callback.
function fullyShown(el: HTMLElement | null) {
  const frame = el?.parentElement;
  if (!el || !frame || !el.clientWidth || !el.clientHeight) return false;
  return frame.scrollHeight <= frame.clientHeight && frame.scrollWidth <= frame.clientWidth;
}

/** A short approval can be decided here. Review opens the same card above the workspace
 * so its buttons are reachable even in a thread shorter than the card's footer. */
export function WaitingDecision({ request: r, refresh }: { request: PendingRequest; refresh: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const sending = useRef(false), text = useRef<HTMLSpanElement>(null);
  const { summary, original, approval, once, deny } = waitingApproval(r);
  const [review, setReview] = useState(false), [shown, setShown] = useState('');
  useEffect(() => {
    const el = text.current, view = el?.ownerDocument.defaultView;
    if (!once || !el || !view?.IntersectionObserver) return;
    const observer = new view.IntersectionObserver(([entry]) => {
      setShown(entry?.intersectionRatio === 1 && fullyShown(el) ? summary : '');
    }, { threshold: 1 });
    observer.observe(el);
    return () => observer.disconnect();
  }, [once, summary]);
  if (r.state !== 'pending') return null;
  const decide = async (decision: 'allow-once' | 'deny') => {
    if (sending.current) return;
    if (decision === 'allow-once' && (!once || shown !== summary || !fullyShown(text.current))) { setReview(true); return; }
    sending.current = true; setBusy(true); setError('');
    try { await submitAnswer(managedApi.answer, r, {}, decision); refresh(); }
    catch (e) { setError((e as Error).message); sending.current = false; setBusy(false); }
  };
  return <>
    <span className="managed-waiting-title"><span ref={text}>{markedRequestText(approval ? original : r.title)}</span></span>
    {deny && <button type="button" className="btn sm" disabled={busy} onClick={() => void decide('deny')}>Deny</button>}
    {r.kind === 'approval' && (once && shown === summary
      ? <button key="once" type="button" className="btn sm managed-waiting-choice" disabled={busy} onClick={() => void decide('allow-once')}>Allow once</button>
      : <button key="review" type="button" className="btn sm managed-waiting-choice" disabled={busy} onClick={() => setReview(true)}>Review</button>)}
    {review && <Modal title="Review request" onClose={() => setReview(false)}>
      <div className="managed-review"><RequestCard request={r} refresh={refresh} /></div>
    </Modal>}
    {error && <span role="alert">{error}</span>}
  </>;
}

/** What the live regions of every request card on this page have said (announcement): one card speaks for a request. */
const SAID = new Set<string>();
/** The beat between a single-choice pick and the next question (Beautiful UI's ApprovalCard waits 480ms). */
const ADVANCE_MS = 480;

/**
 * An in-turn request (Phase 2, 2026-11-25, docs/COMPONENTS.md, "The request card's face"): a runtime's own approval or
 * question inside a turn that is paused waiting on it, drawn by RequestFace. This card holds what the person picked (with
 * the request it belongs to) and the answer: managedApi.answer with the request's binding and `{ decision, answers }`, one
 * string per question touched, exactly as the card before Phase 2 sent it. The decisions, their labels, order and when
 * each can be pressed are those of the card before. No clock: a request waits until it is answered, cancelled or its turn
 * ends (the owner, 2026-11-25).
 *
 * With several questions (2026-12-01, slice 2) it also holds which one is shown, with the request it belongs to; a pick on
 * a single-choice question moves to the next one by itself after a short beat (never from the last, never under reduced
 * motion: there the person presses Continue), and the stack's height is measured so it can ease between questions. When
 * the shown question changes while the card has the focus (or the focus fell to the page because the question that held
 * it was hidden), the new question's first field takes it.
 */
export function RequestCard({ request: r, refresh }: { request: PendingRequest; refresh: () => void }) {
  const name = `rq-${useId()}`;
  const [held, setHeld] = useState<CardPicks>({ id: r.id, picks: {} }), [busy, setBusy] = useState(false), [error, setError] = useState(''), [said, setSaid] = useState('');
  const [at, setAt] = useState<CardStep>({ id: r.id, step: 0, dir: 'up' });
  const picks = picksOf(held, r.id), step = stepOf(at, r.id);
  const stack = useEasedHeight<HTMLDivElement>(), timer = useRef<number | undefined>(undefined), moved = useRef(false);
  useEffect(() => { const words = announcement(r, r.state, SAID); if (words) setSaid(words); }, [r]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // the new question's first field takes the focus when the card had it
  useEffect(() => {
    const pane = stack.el;
    if (!moved.current || !pane) return;
    moved.current = false;
    const doc = pane.ownerDocument, card = pane.closest('.rq'), active = doc.activeElement;
    if (!active || active === doc.body || card?.contains(active)) pane.querySelector<HTMLElement>('input, textarea')?.focus({ preventScroll: true });
  }, [stack.el]);
  const go = (next: number) => {
    window.clearTimeout(timer.current);
    moved.current = true;
    setAt((prev) => { const cur = stepOf(prev, r.id), to = Math.min(Math.max(next, 0), Math.max(r.questions.length - 1, 0)); return { id: r.id, step: to, dir: to < cur ? 'down' : 'up' }; });
  };
  const answer = async (decision: RuntimeAnswer['decision']) => {
    window.clearTimeout(timer.current);
    setBusy(true); setError('');
    try { await submitAnswer(managedApi.answer, r, picks, decision); refresh(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const change = (q: RuntimeQuestion, c: PickChange) => {
    setHeld((h) => changed(h, r, q, c));
    window.clearTimeout(timer.current);
    if (autoAdvance(r.questions, q, c, step) && !reducedMotion()) { const next = step + 1; timer.current = window.setTimeout(() => go(next), ADVANCE_MS); }
  };
  return <RequestFace request={r} name={name} picks={picks} busy={busy} error={error} said={said} onChange={change} onDecide={(d) => void answer(d)}
    step={step} onStep={go} paneRef={stack.ref} stackHeight={stack.height} stepDir={at.dir} />;
}
