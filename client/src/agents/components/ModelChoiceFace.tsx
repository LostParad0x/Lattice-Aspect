import type { Ref } from 'react';
import { ChevronRight, Download, ExternalLink, MessageSquare, Play, X } from 'lucide-react';
import { TIGHT_LABEL, TIGHT_WORDS } from '@shared/local-hardware';
import { ONECLICK_STEP_WORDS, sizeText } from '@shared/local-oneclick';
import type { ModelCardAction } from '../managed-api';
import { CompareColumnFace, Sheet } from '../../panels/LocalAssessment';
import type { ModelCandidate } from '@shared/components-model';
import { EntityChip } from '../../ui/EntityChip';
import { Meter } from '../../ui/Meter';
import { StepRing } from '../../ui/StepRing';
import { ValuePill } from '../../ui/ValuePill';
import { deliveryWords } from './model';
import {
  MODEL_PRESS_NOTE, agentSuggestedWindow, buildCompareItem, canArmSetup, candidateLadder, candidateSources,
  candidateSpecs, cardStatus, cardTitle, fitMeter, leadFigure, madeByWords, pinFor, recommendationQuestion, shownCandidate, standingWords,
  type EvidenceRead, type ModelCardView, type TransferRead,
} from './model-card-model';

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const tokens = (n: number) => n.toLocaleString('en-US');

export interface ModelChoiceFaceProps {
  view: ModelCardView;
  agentName: string;
  evidence: EvidenceRead;
  transfer: TransferRead;
  /** Selected context window per candidate (0-based index -> tokens, or undefined when waiting for an explicit pick). */
  windows: Readonly<Record<number, number | undefined>>;
  /** Whether "Show the working" is expanded. */
  working: boolean;
  /** Which action is currently in flight ('download-1', 'setup-1', 'chosen-1', 'cancel', ...). */
  busy?: string;
  /** Inline refusal or network error message. */
  problem?: string;
  /** 0-based candidate column whose action produced `problem`, when applicable (renders directly below that candidate's buttons). */
  problemCandidate?: number;
  /** Why nothing can be sent/acted in this conversation (archived or held by another front end). */
  blocked?: string;
  /** Polite live-region announcement on state change. */
  said?: string;
  boxRef?: Ref<HTMLElement>;
  onWindow?: (index: number, window: number | undefined) => void;
  onAct?: (action: ModelCardAction, option?: number) => void;
  onTell?: (rank: number, window: number | undefined) => void;
  onOpenLocal?: (repo?: string) => void;
  onCancel?: (kind: 'set' | 'run') => void;
  onWorking?: (open: boolean) => void;
  /** The candidate shown as the recommendation (0-based); undefined: the best ranked. */
  focus?: number;
  /** Whether the alternatives are open. */
  alts?: boolean;
  /** Shows that candidate as the recommendation (its own buttons come with it). */
  onFocus?: (index: number) => void;
  onAlts?: (open: boolean) => void;
  /** Whether "Details and options" is open; undefined: open only when the shown candidate needs a choice there first. */
  more?: boolean;
  onMore?: (open: boolean) => void;
}

/** What the shown candidate needs from the person, inside Details and options, before its Download and set up can be
 * pressed (a tight window to pick), in canArmSetup's words; undefined when nothing (a blocked one offers no setup). */
export function needsBeforePrimary(c: ModelCandidate, picked: number | undefined): string | undefined {
  if (c.blocked) return undefined;
  const check = canArmSetup(c, picked);
  return check.ok ? undefined : check.why;
}

/**
 * The model comparison and model choice card's face (Milestone 2, 2026-11-28; docs/COMPONENTS.md "Model comparison card"),
 * drawn from its props alone: no hook, no fetch. Reuses CompareColumnFace (with showMemory=true) and Sheet from
 * LocalAssessment.tsx so measured performance and memory evidence stay visually distinct from estimates. Every colour comes
 * from theme tokens.
 *
 * Since 2026-12-01 (slice 2, Beautiful UI's RecommendationCard; docs/UI-STANDARD.md "Decisions and questions") it reads as
 * a recommendation: its primary action's words as the heading, one sentence naming the candidate shown (an entity chip)
 * and the figure it leads with (a value pill), that candidate's full column under it (configuration, window, its other
 * buttons), and a foot with the candidate's own fit judgement as a three-bar meter at the left and Alternatives and the
 * primary action at the right. Every candidate's column stays in the page (the others hidden), so what a press would run
 * is always drawn beside the button that runs it. Picking an alternative shows it in the recommendation's place.
 */
export function ModelChoiceFace(p: ModelChoiceFaceProps) {
  const { view, evidence, transfer } = p, body = view.body;
  const status = cardStatus(view, transfer);
  const title = cardTitle(view);
  const locked = !!p.blocked || !!p.busy || status.state === 'running' || status.state === 'off';
  const hasWorking = body.candidates.some((c, i) => {
    const pin = pinFor(body, i, evidence);
    return candidateSources(c, pin).length > 0 || candidateLadder(c, pin).length > 0;
  });
  const focus = shownCandidate(body, p.focus), lead = body.candidates[focus]!, leadItem = buildCompareItem(lead, pinFor(body, focus, evidence), body.cardName);
  const leadMeter = fitMeter(leadItem), figure = leadFigure(lead, p.windows[focus]), several = body.candidates.length > 1;
  // at rest the column, the window choice and the other buttons are behind one closed disclosure; it opens by itself when
  // the shown candidate needs something there before its primary can be pressed, which the foot says too
  const needs = needsBeforePrimary(lead, p.windows[focus]), moreOpen = p.more ?? !!needs;
  /** A candidate's Download and set up button: in its column, or (for the candidate shown) at the foot's right. */
  const setupButton = (c: ModelCandidate, index: number) => {
    const picked = p.windows[index], setupAction = `setup-${index + 1}` as ModelCardAction, setupCheck = canArmSetup(c, picked);
    return (
      <button
        type="button"
        className="btn sm primary"
        disabled={!setupCheck.ok || locked}
        title={setupCheck.ok ? undefined : setupCheck.why}
        onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
        onClick={() => p.onAct?.(setupAction, picked)}
      >
        <Play size={13} aria-hidden />{' '}
        {p.busy === setupAction ? 'Starting…' : c.here ? 'Set it up' : 'Download and set up'}
      </button>
    );
  };
  return (
    <section
      ref={p.boxRef}
      tabIndex={-1}
      className={`cmp-card mcard dq st-${status.state}`}
      role="group"
      aria-label={`${title} from ${p.agentName}, ${status.chip.toLowerCase()}`}
    >
      <header className="cmp-head">
        <span className="cmp-kind">{title}</span>
        {body.cardName ? <span className="mcard-gpu">{body.cardName}</span> : null}
        <span className="cmp-src" title={`Requested by ${p.agentName}`}>Asked by {p.agentName}</span>
        <span className="mcard-reason">{madeByWords(body.madeBy)}</span>
        <span className="grow" />
        <time className="cmp-time" dateTime={view.createdAt}>{hhmm(view.createdAt)}</time>
        <span className={`cmp-state mcard-state st-${status.state}`}>{status.chip}</span>
      </header>

      <div className="cmp-body mcard-body">
        <p className="dq-title">{recommendationQuestion(view, lead)}</p>
        <p className="dq-line" key={focus}>
          {standingWords(body, lead)} <EntityChip name={lead.name} title={lead.name} /> ({lead.label}){figure ? <>, at <ValuePill tone="accent">{figure}</ValuePill></> : null}.
        </p>

        {body.rankedBy && several ? <p className="cmp-note mcard-ranked">Ranked by {body.rankedBy}</p> : null}

        {body.notice ? <p className="mcard-notice" role="note">{body.notice}</p> : null}

        <details className="mcard-more" open={moreOpen} onToggle={(e) => { if (e.currentTarget.open !== moreOpen) p.onMore?.(e.currentTarget.open); }}>
        <summary className="mcard-more-head"><ChevronRight size={13} className="mcard-more-chev" aria-hidden /> Details and options</summary>
        <div className="mc-grid mcard-grid" data-cols={1}>
          {body.candidates.map((c, index) => {
            const pin = pinFor(body, index, evidence);
            const item = buildCompareItem(c, pin, body.cardName);
            const spec = candidateSpecs(c, pin, body.cardName);
            const picked = p.windows[index];
            const suggested = agentSuggestedWindow(body, c);
            const downloadAction = `download-${index + 1}` as ModelCardAction;
            const setupCheck = canArmSetup(c, picked);
            const canDownload = c.source.kind !== 'pick' && !c.here;
            const selectId = `mcard-win-${view.id}-${index}`;
            return (
              <div key={`${c.rank}-${c.name}`} className="mcard-cand" hidden={index !== focus}>
              <CompareColumnFace item={item} showMemory={true}>
                <div className="mcard-col-extra">
                  <dl className="mcard-spec" aria-label={`Configuration for ${c.name}`}>
                    {spec.architecture ? <div className="mcard-spec-row"><dt>Architecture</dt><dd>{spec.architecture}</dd></div> : null}
                    <div className="mcard-spec-row"><dt>Quantisation</dt><dd>{spec.quantization}</dd></div>
                    {spec.revision ? <div className="mcard-spec-row"><dt>File revision</dt><dd><code>{spec.revision}</code></dd></div> : null}
                    {spec.card ? <div className="mcard-spec-row"><dt>GPU</dt><dd>{spec.card}</dd></div> : null}
                    {spec.engine || spec.kv ? <div className="mcard-spec-row"><dt>Deployment</dt><dd>{[spec.engine, spec.kv].filter(Boolean).join(' · ')}</dd></div> : null}
                    {spec.toFetch ? <div className="mcard-spec-row"><dt>Download</dt><dd>{spec.toFetch}</dd></div> : null}
                    {spec.here ? <div className="mcard-spec-row"><dt>On this PC</dt><dd className="mcard-path"><code>{spec.here}</code></dd></div> : null}
                  </dl>

                  {spec.notes.length ? (
                    <ul className="mcard-notes">
                      {spec.notes.map((n) => <li key={n}>{n}</li>)}
                    </ul>
                  ) : null}

                  {c.windows.length > 0 && !c.blocked ? (
                    <div className="mcard-win">
                      <label className="mcard-win-label" htmlFor={selectId}>Context window</label>
                      <select
                        id={selectId}
                        className="select mcard-win-select"
                        value={picked !== undefined ? String(picked) : ''}
                        disabled={locked}
                        onChange={(e) => {
                          const raw = e.currentTarget.value;
                          p.onWindow?.(index, raw ? Number(raw) : undefined);
                        }}
                      >
                        {c.needsChoice || picked === undefined ? (
                          <option value="">{c.needsChoice ? 'Pick a tight window…' : 'Use app default'}</option>
                        ) : null}
                        {c.windows.map((w) => {
                          const isTight = c.tight.includes(w);
                          const isSuggested = suggested === w;
                          return (
                            <option key={w} value={String(w)}>
                              {tokens(w)} tokens{isTight ? ` — ${TIGHT_LABEL}` : ''}{isSuggested ? ' (agent suggested)' : ''}
                            </option>
                          );
                        })}
                      </select>
                      {c.tight.length > 0 && picked !== undefined && c.tight.includes(picked) ? (
                        <p className="mcard-tight-note">{TIGHT_WORDS}</p>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="mcard-actions">
                    {/* the candidate shown has its Download and set up at the foot's right (once: never twice) */}
                    {!c.blocked && index !== focus ? setupButton(c, index) : null}
                    {canDownload ? (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={locked}
                        onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
                        onClick={() => p.onAct?.(downloadAction)}
                      >
                        <Download size={13} aria-hidden />{' '}
                        {p.busy === downloadAction ? 'Starting…' : 'Download'}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={!!p.blocked || !!p.busy}
                      onClick={() => p.onTell?.(c.rank, picked)}
                    >
                      <MessageSquare size={13} aria-hidden />{' '}
                      {p.busy === `chosen-${c.rank}` ? 'Sending…' : 'Tell the agent'}
                    </button>
                    <button
                      type="button"
                      className="btn sm ghost"
                      onClick={() => p.onOpenLocal?.(c.source.kind === 'hub' ? c.source.repo : undefined)}
                    >
                      <ExternalLink size={12} aria-hidden /> Open in Local models
                    </button>
                  </div>
                  {!setupCheck.ok && setupCheck.why ? <p className="mcard-why-disabled">{setupCheck.why}</p> : null}
                  {p.problem && p.problemCandidate === index && index === focus ? (
                    <div className="err cmp-problem mcard-col-problem" role="alert">{p.problem}</div>
                  ) : null}
                </div>
              </CompareColumnFace>
              </div>
            );
          })}
        </div>
        </details>

        {hasWorking ? (
          <div className="mcard-working-wrap">
            <button
              type="button"
              className="ide-link ma-door mcard-door"
              aria-expanded={p.working}
              onClick={() => p.onWorking?.(!p.working)}
            >
              <ChevronRight size={13} className="ma-chev" aria-hidden /> {p.working ? 'Hide the working' : 'Show the working'}
            </button>
            {p.working ? (
              <div className="mcard-working">
                {body.candidates.map((c, index) => {
                  const pin = pinFor(body, index, evidence);
                  const sources = candidateSources(c, pin);
                  const ladder = candidateLadder(c, pin);
                  return (
                    <section key={`work-${c.rank}-${c.name}`} className="mcard-work-col" aria-label={`Working for ${c.name}`}>
                      <h5 className="ma-cap">{`#${c.rank} ${c.name}`}</h5>
                      {ladder.length > 0 ? (
                        <table className="ma-ladder ui-table">
                          <thead>
                            <tr>
                              <th scope="col">Window</th>
                              <th scope="col">Here</th>
                              <th scope="col">How it is known</th>
                              <th scope="col">Needs</th>
                            </tr>
                          </thead>
                          <tbody>
                            {ladder.map((r) => (
                              <tr key={r.tokens} className={`${r.chosen ? 'ma-on' : ''}${r.fits || r.tight ? '' : ' ma-no'}`.trim() || undefined}>
                                <td>
                                  {tokens(r.tokens)}
                                  {r.chosen ? <span className="ma-tag">default</span> : null}
                                  {r.own ? <span className="faint"> (its own limit)</span> : null}
                                </td>
                                <td className={r.tight ? 'ma-tight' : r.fits ? 'ma-fits' : r.known === 'not known' ? 'faint' : 'ma-nofit'}>
                                  {r.tight ? TIGHT_LABEL : r.fits ? 'fits' : r.known === 'not known' ? 'not known' : 'does not fit'}
                                </td>
                                <td><span className={`ma-known ma-known-${r.known === 'not known' ? 'none' : r.known}`}>{r.how}</span></td>
                                <td className="ma-num">{r.needGiB !== null ? `${r.needGiB} GiB` : '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      ) : null}
                      {sources.length > 0 ? (
                        <div className="mcard-sheets">
                          {sources.map((s, si) => <Sheet key={`${s.kind}-${si}`} s={s} />)}
                        </div>
                      ) : null}
                      {pin?.kind === 'hub' && pin.hardwareAt ? (
                        <p className="cmp-note">Hardware read {hhmm(pin.hardwareAt)} · {pin.fresh.status === 'live' ? 'read live' : `from ${pin.fresh.status} copy`} · commit <code>{pin.revision.slice(0, 8)}</code></p>
                      ) : null}
                    </section>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {status.state !== 'open' ? (
        <div className={`mcard-status t-${status.tone}`} role="status">
          <div className="mcard-status-head">
            <strong>{status.headline}</strong>
            {status.canCancel && status.cancelKind ? (
              <button
                type="button"
                className="btn sm"
                disabled={p.busy === 'cancel'}
                onClick={() => p.onCancel?.(status.cancelKind!)}
              >
                <X size={13} aria-hidden />{' '}
                {p.busy === 'cancel' ? 'Cancelling…' : status.cancelKind === 'run' ? 'Cancel setup' : 'Cancel download'}
              </button>
            ) : null}
          </div>
          {status.detail ? <p className="mcard-status-detail">{status.detail}</p> : null}
          {status.progress ? (
            <div className="mcard-progress">
              {status.progress.totalBytes !== null && status.progress.totalBytes > 0 ? (
                <>
                  <div className="mcard-bar" role="progressbar" aria-valuenow={status.progress.pct ?? 0} aria-valuemin={0} aria-valuemax={100}>
                    <div className="mcard-bar-fill" style={{ width: `${status.progress.pct ?? 0}%` }} />
                  </div>
                  <p className="mcard-progress-line">
                    {sizeText(status.progress.doneBytes)} of {sizeText(status.progress.totalBytes)}
                    {status.progress.pct !== null ? ` (${status.progress.pct}%)` : ''}
                    {status.progress.speed ? ` · ${status.progress.speed}` : ''}
                  </p>
                </>
              ) : null}
              {status.progress.steps?.length ? (
                <ol className="mcard-steps">
                  {status.progress.steps.map((st) => (
                    <li key={st.id} className={`mcard-step s-${st.state}`}>
                      <span className="mcard-step-name">{st.title ?? ONECLICK_STEP_WORDS[st.id]}</span>
                      <span className="mcard-step-state">{st.state === 'done' ? 'Done' : st.state === 'skipped' ? 'Already ready' : st.state === 'running' ? 'Running' : st.state === 'failed' ? 'Failed' : st.state === 'stopped' ? 'Stopped' : 'Waiting'}</span>
                      {st.detail ? <span className="mcard-step-detail">{st.detail}</span> : null}
                    </li>
                  ))}
                </ol>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* a card-level problem, or one from a candidate that is not the one shown now (never left hidden in its column) */}
      {p.problem && p.problemCandidate !== focus ? (
        <div className="err cmp-problem mcard-problem" role="alert">{p.problem}</div>
      ) : null}

      {several && p.alts ? (
        <div className="dq-alts" role="group" aria-label="Other models">
          <p className="dq-alts-cap">Other models</p>
          {body.candidates.map((c, index) => {
            if (index === focus) return null;
            const m = fitMeter(buildCompareItem(c, pinFor(body, index, evidence), body.cardName));
            return (
              <button key={`alt-${c.rank}-${c.name}`} type="button" className="dq-alt" onClick={() => p.onFocus?.(index)}>
                <StepRing n={c.rank} />
                <span className="dq-alt-name">{c.name}<span className="dq-alt-sub"> · {c.label}</span></span>
                {m ? <Meter level={m.level} tone={m.tone} words={m.words} className="dq-alt-meter" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="cmp-foot dq-foot mcard-decide">
        {leadMeter ? <Meter level={leadMeter.level} tone={leadMeter.tone} words={leadMeter.words} className="dq-foot-meter" /> : <span className="dq-foot-meter" />}
        <div className="dq-actions">
          {needs ? <span className="mcard-needs" id={`mcard-needs-${view.id}`}>{needs}</span> : null}
          {several ? <button type="button" className="btn sm" aria-expanded={!!p.alts} onClick={() => p.onAlts?.(!p.alts)}>Alternatives</button> : null}
          {!lead.blocked ? setupButton(lead, focus) : null}
        </div>
      </div>

      <footer className="cmp-foot mcard-foot">
        <p className="cmp-note">{MODEL_PRESS_NOTE}</p>
        {view.delivery ? <p className="cmp-note">Your last message to {p.agentName}: {deliveryWords(view.delivery.state).words.toLowerCase()}.</p> : null}
        {p.blocked ? <p className="cmp-note mcard-blocked" role="note">{p.blocked}</p> : null}
      </footer>

      <p className="sr-only">{view.speech}</p>
      <div className="sr-only" role="status" aria-live="polite">{p.said ?? ''}</div>
    </section>
  );
}
