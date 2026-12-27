import type { Ref } from 'react';
import { Copy, RotateCcw, Sparkles, X } from 'lucide-react';
import type { StudioAction } from '@shared/components-studio';
import { ResultFace, Shown, quote } from '../../panels/StudioResultParts';
import { deliveryWords } from './model';
import { GONE_WORDS, KEPT_UNREADABLE, KEPT_WORDS, OFF_WORDS, RUNS_HERE, STATE_WORD, againState, cardState, drawnItem, endedWords, filePath, lastPress, madeWords, makingWords, pressWords, type KeptRead, type LiveRead, type StudioView } from './studio-model';

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** A path with a break opportunity after each separator, so it wraps there before anywhere else. */
const atSeparators = (p: string) => p.split(/(?<=[\\/])/).flatMap((part, i) => (i ? [<wbr key={i} />, part] : [part]));

export interface StudioResultFaceProps {
  view: StudioView;
  agentName: string;
  live: LiveRead;
  kept: KeptRead;
  /** The press being sent now ('make-again', 'cancel', 'share' or 'variations'). */
  busy?: string;
  /** A refusal or a lost answer, in words. */
  problem?: string;
  /** Why nothing can be sent from this conversation now (archived, held by another front end): the card is read only. */
  blocked?: string;
  /** The person's own note for Ask for variations. */
  note: string;
  copied?: boolean;
  /** What the card's polite live region says. */
  said?: string;
  boxRef?: Ref<HTMLElement>;
  onAct?: (action: StudioAction) => void;
  onVariations?: () => void;
  onNote?: (note: string) => void;
  onReuse?: () => void;
  onStart?: () => void;
  onOpenStudio?: () => void;
  onCopyPath?: () => void;
}

/**
 * The Creative Studio result card's face (Phase 2, component 2, WP5, 2026-11-25; docs/COMPONENTS.md "Phase 2"), drawn from its
 * props alone: no hook, no call. A done run is drawn with the Studio's own face (StudioResultParts.tsx ResultFace); being
 * made, failed, stopped, its kept record and the module off are drawn from the live run, its kept record or the card's own
 * body. Make again is the one accent button: it runs on this PC, the agent cannot press it, and when it cannot go now it
 * says why and offers Open in Creative Studio. No clock ticks on it, and nothing on it expires.
 */
export function StudioResultFace(p: StudioResultFaceProps) {
  const { view, live, kept } = p, body = view.body, state = cardState(body, live), item = drawnItem(body, live, kept), liveItem = live.kind === 'read' ? live.live.item : undefined;
  const again = againState(live), last = lastPress(view), pressed = pressWords(last), path = filePath(body, live, kept);
  const locked = !!p.blocked || !!p.busy || !!last?.running;
  const what = body.kind === 'image' ? 'Picture' : 'Video';
  const pathLine = path ? <p className="srs-path"><code>{atSeparators(path)}</code><button type="button" className="btn ghost sm" onClick={p.onCopyPath}><Copy size={13} aria-hidden /> {p.copied ? 'Copied' : 'Copy path'}</button></p> : null;
  const fromLive = !!liveItem, picture = liveItem?.files.find((f) => f.kind === 'image' && !!f.url);
  const canReuse = state !== 'off' && (fromLive || kept.kind === 'read');
  // Share only when the live view says it can go here, named by the project (no button that cannot succeed)
  const share = live.kind === 'read' && live.live.share?.ok ? live.live.share : undefined;
  const ended = state === 'failed' || state === 'stopped' ? endedWords(state, item, body) : undefined;
  return <section ref={p.boxRef} tabIndex={-1} className={`cmp-card srs st-${state}`} role="group" aria-label={`Creative Studio ${what.toLowerCase()} for ${p.agentName}, ${STATE_WORD[state].toLowerCase()}`}>
    <header className="cmp-head">
      <span className="cmp-kind">{what}</span>
      <span className="srs-mark">Creative Studio</span>
      <span className="cmp-src">{body.madeBy.by === 'again' ? 'Made again from another card' : `Asked for by ${p.agentName}`}</span>
      <span className="grow" />
      <time className="cmp-time" dateTime={view.createdAt}>{hhmm(view.createdAt)}</time>
      <span className={`cmp-state srs-state st-${state}`}>{STATE_WORD[state]}</span>
    </header>
    {state === 'done' && fromLive ? <div className="srs-face"><ResultFace item={item} time="clock" still>{pathLine}</ResultFace></div> : <div className="cmp-body srs-body">
      {state === 'making' ? <p className="srs-line">{makingWords(body)}</p> : null}
      {ended ? <><p className="srs-headline">{ended.headline}</p>{ended.advice ? <p className="srs-line">{ended.advice}</p> : null}</> : null}
      {state === 'kept' ? <p className="srs-line srs-kept">{kept.kind === 'failed' ? KEPT_UNREADABLE : KEPT_WORDS}</p> : null}
      {state === 'off' ? <p className="srs-line srs-kept">{OFF_WORDS}</p> : null}
      {state === 'unknown' ? <p className="srs-line srs-unknown">{GONE_WORDS}</p> : null}
      {state === 'done' && !fromLive && live.kind === 'read' && kept.kind === 'failed' ? <p className="srs-line">{KEPT_UNREADABLE}</p> : null}
      <p className="cs-quote">{quote(item, 320)}</p>
      <Shown item={item} />
      {(state === 'done' || state === 'kept' || state === 'off') && item.endedAt && item.state === 'done' ? <p className="cs-made">{madeWords(item)}</p> : null}
      {state === 'done' || state === 'kept' || state === 'off' ? pathLine : null}
    </div>}
    {body.notice ? <p className="srs-notice" role="note">{body.notice}</p> : null}
    {pressed ? <p className={`srs-press t-${pressed.tone}`}>{pressed.words}</p> : null}
    {p.problem ? <div className="err cmp-problem srs-problem" role="alert">{p.problem}</div> : null}
    <div className="cmp-foot srs-foot">
      <div className="srs-actions">
        <button type="button" className="btn primary" disabled={!again.armed || locked} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }} onClick={() => p.onAct?.('make-again')}><Sparkles size={14} aria-hidden /> {p.busy === 'make-again' ? 'Making again…' : 'Make again'}</button>
        {state === 'making' ? <button type="button" className="btn" disabled={locked} onClick={() => p.onAct?.('cancel')}><X size={14} aria-hidden /> {p.busy === 'cancel' ? 'Cancelling…' : 'Cancel'}</button> : null}
        {state === 'done' && fromLive && share ? <button type="button" className="btn" disabled={locked} onClick={() => p.onAct?.('share')}>{p.busy === 'share' ? 'Sharing…' : `Share to ${share.project}`}</button> : null}
        {canReuse ? <button type="button" className="btn ghost" onClick={p.onReuse}><RotateCcw size={14} aria-hidden /> Use these settings again</button> : null}
        {picture && state === 'done' ? <button type="button" className="btn ghost" onClick={p.onStart}>Start from this picture</button> : null}
      </div>
      <p className="cmp-note">{RUNS_HERE}</p>
      {!again.armed && again.why && state !== 'off' ? <p className="cmp-note srs-why">{again.why}</p> : null}
      {!again.armed && again.openStudio ? <button type="button" className="btn ghost sm" onClick={p.onOpenStudio}>Open in Creative Studio</button> : null}
      {p.blocked ? <p className="cmp-note srs-blocked" role="note">{p.blocked}</p> : null}
    </div>
    <div className="srs-ask">
      <label className="srs-ask-label" htmlFor={`srs-note-${view.id}`}>Ask the agent for variations</label>
      <div className="srs-ask-row">
        <input id={`srs-note-${view.id}`} type="text" className="cq-other srs-note" value={p.note} maxLength={2000} placeholder="What to change (optional)" disabled={!!p.blocked} onChange={(e) => p.onNote?.(e.currentTarget.value)} />
        <button type="button" className="btn sm" disabled={!!p.blocked || !!p.busy} onClick={p.onVariations}>{p.busy === 'variations' ? 'Asking…' : 'Ask for variations'}</button>
      </div>
      {view.delivery ? <p className="cmp-note">Your last request for variations: {deliveryWords(view.delivery.state).words.toLowerCase()}.</p> : null}
    </div>
    <p className="sr-only">{view.speech}</p>
    <div className="sr-only" role="status" aria-live="polite">{p.said ?? ''}</div>
  </section>;
}
