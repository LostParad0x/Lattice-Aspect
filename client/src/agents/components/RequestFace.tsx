import { Check, ChevronDown, ChevronUp, PauseCircle } from 'lucide-react';
import type { PendingRequest, RuntimeDecision, RuntimeQuestion } from '@shared/unified';
import { ChoiceRows, QuestionFieldset } from './ChoiceRows';
import { markedRequestText } from './RequestText';
import { hasInvisibleText, visibleRequestText, requestFields, decisionLabel, fileFace, outcomeWords, patchFaces, requestTitle, type FileFace, pausedWords, requestHint, requestKind, requestReady, requestStateWord, requestValue, type PickChange, type RequestPicks } from './request-model';

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** A scope short enough to sit on the header row: no path in it and 40 characters at most ("This action only"). */
const shortScope = (scope: string): boolean => scope.length <= 40 && !/[\\/]/.test(scope);
/** A scope's words with a break opportunity after each path separator, so a long path wraps there before anywhere else. */
const atSeparators = (scope: string) => scope.split(/(?<=[\\/])/).map(markedRequestText).flatMap((part, i) => (i ? [<wbr key={i} />, part] : [part]));

/**
 * What would run, under the heading (2026-12-01, after the second real turn drew the app's notes inside a command's block).
 * With the request's parts (shared/unified.ts RequestParts): the agent's own description as a plain sentence, the command
 * alone in the recessed mono block (scrolling in place when long, never cut), and the app's notes as quiet lines under it,
 * each on its own line. A file tool's parts (a file, its change or content) draw as FileChange. A request without parts (an
 * older one, another runtime's) shows its detail whole, as before. The client never splits a detail into parts by guessing
 * at its line breaks, or reads a file request's arguments out of its detail.
 */
export function RequestDetail({ r }: { r: Pick<PendingRequest, 'detail' | 'parts'> & { scope?: string } }) {
  const p = r.parts;
  const fields = requestFields(r);
  if (fields.some(([, value]) => hasInvisibleText(value))) return <>
    <p className="rq-note">Invisible characters are shown as Unicode escapes. Review the full request before allowing it.</p>
    {fields.map(([label, value], i) => <div key={i}>
      <p className="rq-about">{label}</p>
      <pre className="rq-detail">{markedRequestText(value)}</pre>
    </div>)}
    {p?.cut && <p className="rq-note">The tool supplied only part of this request.</p>}
  </>;
  // patch text (Codex's apply_patch, Hermes' patch): each file it changes, drawn as a file request is (patchFaces)
  const patch = patchFaces(p, r.scope ?? '');
  if (patch) return <>
    {patch.faces.map((f, i) => <FileChange key={i} f={f} />)}
    {patch.notes.length ? <div className="rq-notes">{patch.notes.map((n, i) => <p key={i} className="rq-note">{n}</p>)}</div> : null}
  </>;
  const file = fileFace(p, r.scope ?? '');
  if (file) return <FileChange f={file} />;
  if (!p || (!p.about && !p.command && !p.notes?.length)) return r.detail ? <pre className="rq-detail">{r.detail}</pre> : null;
  return <>
    {p.about ? <p className="rq-about">{p.about}</p> : null}
    {p.command ? <pre className="rq-detail rq-command">{p.command}</pre> : null}
    {p.notes?.length ? <div className="rq-notes">{p.notes.map((n, i) => <p key={i} className="rq-note">{n}</p>)}</div> : null}
  </>;
}

/**
 * A file tool's request (2026-12-01, after the third real turn drew an Edit's arguments as raw JSON; request-model.ts
 * fileFace): the file's name with its folder quiet beside it (the whole path in its title), the change in the recessed block
 * as the thread's rows draw a diff (removed lines in the danger signal, added ones in the ok signal, each with its sign), a
 * Write as its first lines, and the notes as quiet lines under it.
 */
function FileChange({ f }: { f: FileFace }) {
  return <>
    <p className="rq-file" title={f.path}><span className="rq-file-name">{f.name}</span>{f.folder ? <span className="rq-file-dir">{f.folder}</span> : null}</p>
    {f.lines.length ? <div className="rq-detail rq-diff" role="group" aria-label={`The change to ${f.name}`}>
      {f.lines.map((l, i) => <div key={i} className={`tp-dl t-${l.t}`}>{l.t === 'add' || l.t === 'del' ? <span className="tp-dl-sign" aria-label={l.t === 'add' ? 'added' : 'removed'}>{l.t === 'add' ? '+' : '−'}</span> : null}<span className="tp-dl-text">{l.s || ' '}</span></div>)}
      {f.more ? <div className="tp-dl t-note">{f.more} more line{f.more === 1 ? '' : 's'}</div> : null}
    </div> : null}
    {f.notes.length ? <div className="rq-notes">{f.notes.map((n, i) => <p key={i} className="rq-note">{n}</p>)}</div> : null}
  </>;
}

export interface RequestFaceProps {
  request: PendingRequest;
  /** Groups each question's inputs (`<name>-q<i>`): the card's useId, or a fixed name where nothing else draws one. */
  name: string;
  picks: RequestPicks;
  busy?: boolean;
  error?: string;
  /** What the card's polite live region says. */
  said?: string;
  onChange?: (q: RuntimeQuestion, change: PickChange) => void;
  onDecide?: (decision: RuntimeDecision) => void;
  /** With several questions, the one shown (0-based; clamped), and where Previous, Next, Continue and Skip go. */
  step?: number;
  onStep?: (step: number) => void;
  /** Given the shown question's pane, so the card can measure it; and the height the stack eases to (undefined: natural). */
  paneRef?: (el: HTMLDivElement | null) => void;
  stackHeight?: number;
  /** Which way the counter's digit rolls (the step went up or down). */
  stepDir?: 'up' | 'down';
}

/**
 * The request card's face (Phase 2, 2026-11-25, docs/COMPONENTS.md, "The request card's face"): drawn from its props only,
 * so the card (RequestCard: its picks, its step, the answer route) and Theme Studio's conversation scene draw the same
 * thing. Waiting: the agent is paused until the person decides or answers, with no time limit (the owner, 2026-11-25: a request
 * waits until it is answered, cancelled or its turn ends); the questions with the question component's form elements;
 * the decisions. Otherwise: what became of it, in plain words.
 *
 * Since 2026-12-01 (slice 2, Beautiful UI's ApprovalCard anatomy; docs/UI-STANDARD.md "Decisions and questions"): the
 * request's title is the card's heading and what would run sits in a recessed block directly under it. With several
 * questions one is shown at a time (all stay in the page, the others hidden), with a counter and Previous and Next at the
 * foot's left. The decisions are the foot's buttons in their order, the allowing one the primary, drawn from the right.
 * While questions remain and not every required one has something in it, Continue (and Skip, on an optional one left
 * empty) stands in the place of Send answer; Send answer is there whenever it could be pressed, so it can be pressed at
 * exactly the moments it could before.
 */
export function RequestFace({ request: r, name, picks, busy = false, error = '', said = '', onChange, onDecide, step = 0, onStep, paneRef, stackHeight, stepDir = 'up' }: RequestFaceProps) {
  const shown = r.state, waiting = shown === 'pending', kind = requestKind(r);
  const title = visibleRequestText(r.title), scope = visibleRequestText(r.scope ?? '');
  const count = r.questions.length, stepped = waiting && count > 1, at = Math.min(Math.max(Math.trunc(step) || 0, 0), Math.max(count - 1, 0)), last = at >= count - 1;
  const field = (q: RuntimeQuestion, i: number) => {
    const qn = `${name}-q${i}`, hint = requestHint(q), pick = picks[q.id];
    if (!waiting) {
      const given = r.response?.answers?.[q.id]?.join(', ');
      return <div key={q.id} className="rq-field">
        <p className="cq-question">{markedRequestText(q.question)}</p>
        {given ? <p className="cq-answered"><Check size={14} aria-hidden /><span>You answered: <strong>{markedRequestText(given)}</strong></span></p> : <p className="cmp-note">Not answered.</p>}
      </div>;
    }
    if (!q.options.length) return <div key={q.id} className="rq-field">
      <label className="cq-question" htmlFor={qn}>{markedRequestText(q.question)}</label>
      {hint ? <p className="cmp-note" id={`${qn}-how`}>{hint}</p> : null}
      <input id={qn} type="text" className="cq-other rq-text" value={pick?.other ?? ''} disabled={busy} aria-describedby={hint ? `${qn}-how` : undefined} placeholder="Write your answer…" onChange={(e) => onChange?.(q, { text: e.currentTarget.value })} />
    </div>;
    return <QuestionFieldset key={q.id} question={markedRequestText(q.question)} hint={hint} hintId={`${qn}-how`} disabled={busy}>
      <ChoiceRows name={qn} multiple={!!q.multiple} options={q.options.map((label) => ({ label: markedRequestText(label) }))} checked={(o) => !!pick?.choices.includes(o)} onToggle={(o, on) => onChange?.(q, { option: o, on })}
        own={{ checked: !!pick?.own, text: pick?.other ?? '', onCheck: (on) => onChange?.(q, { own: on }), onText: (text) => onChange?.(q, { text }) }} />
    </QuestionFieldset>;
  };
  const ready = requestReady(r.questions, picks);
  // the question shown: whether it has something in it (Continue), and whether it may be left empty (Skip)
  const current = r.questions[at], filled = !!current && !!requestValue(current, picks[current.id]).trim();
  const allowing = r.decisions.find((d) => d === 'answer' || d.startsWith('allow-'));
  const decision = (d: RuntimeDecision) => {
    if (d === 'answer' && stepped && !last && !ready) return [
      <button key="continue" type="button" className="btn sm primary" disabled={busy || !filled} onClick={() => onStep?.(at + 1)}>Continue</button>,
      ...(current?.optional && !filled ? [<button key="skip" type="button" className="btn sm ghost" disabled={busy} onClick={() => onStep?.(at + 1)}>Skip</button>] : []),
    ];
    return [<button key={d} type="button" className={`btn sm${d === allowing ? ' primary' : ''}`} disabled={busy || d === 'answer' && !ready} onClick={() => onDecide?.(d)}>{decisionLabel(d)}</button>];
  };
  return <div className="rq-row">
    <section className={`cmp-card rq dq s-${shown}`} role="group" aria-label={waiting ? `${kind}: ${title}. ${pausedWords(r)}` : `${kind}: ${title}, ${requestStateWord(shown).toLowerCase()}`}>
      <header className="cmp-head">
        <span className="cmp-kind">{kind}</span>
        {scope && shortScope(scope) ? <span className="rq-scope">{markedRequestText(r.scope)}</span> : null}
        <span className="grow" />
        <time className="cmp-time" dateTime={r.createdAt}>{hhmm(r.createdAt)}</time>
        <span className={`cmp-state rq-state s-${shown}`}>{requestStateWord(shown)}</span>
      </header>
      {scope && !shortScope(scope) ? <p className="rq-scope-line">{atSeparators(r.scope)}</p> : null}
      {waiting ? <p className="rq-paused"><PauseCircle size={15} aria-hidden /><span>{pausedWords(r)}</span></p> : null}
      <div className="cmp-body">
        <p className="rq-title">{title !== r.title || hasInvisibleText(r.scope ?? '') ? markedRequestText(r.title) : requestTitle(title, scope)}</p>
        <RequestDetail r={r} />
        {stepped ? <div className="dq-stack" style={stackHeight !== undefined ? { height: stackHeight } : undefined}>
          {r.questions.map((q, i) => <div key={q.id} className="dq-pane" hidden={i !== at} ref={i === at ? paneRef : undefined}>{field(q, i)}</div>)}
        </div> : r.questions.map(field)}
        {error ? <div className="err cmp-problem" role="alert">{error}</div> : null}
      </div>
      {waiting ? <div className="cmp-foot rq-foot dq-foot">
        {stepped ? <div className="dq-stepper" role="group" aria-label="Questions">
          <button type="button" className="dq-step-btn" aria-label="Previous question" disabled={at === 0} onClick={() => onStep?.(at - 1)}><ChevronUp size={14} aria-hidden /></button>
          <span className="dq-count" aria-live="polite"><span className="sr-only">Question </span><span className="dq-digit" key={at} data-dir={stepDir}>{at + 1}</span><span aria-hidden>/</span><span className="sr-only"> of </span>{count}</span>
          <button type="button" className="dq-step-btn" aria-label="Next question" disabled={last} onClick={() => onStep?.(at + 1)}><ChevronDown size={14} aria-hidden /></button>
        </div> : null}
        <div className="rq-actions dq-actions dq-from-right">{r.decisions.flatMap(decision)}</div>
        <p className="cmp-note dq-foot-line">Your {r.kind === 'approval' ? 'decision' : 'answer'} goes straight to the paused reply. It isn’t sent as a message.</p>
      </div> : <div className="cmp-foot rq-foot"><p className="rq-outcome">{outcomeWords(r)}</p></div>}
      <details className="rq-binding"><summary>Request binding</summary><div className="faint">Policy {r.policyVersion} · turn {r.nativeTurnId}{r.receipt ? ` · receipt ${r.receipt}` : ''}</div><code>{r.argsDigest}</code></details>
      <div className="sr-only" role="status" aria-live="polite">{said}</div>
    </section>
  </div>;
}
