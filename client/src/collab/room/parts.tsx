import type { KeyboardEvent, ReactNode } from 'react';
import { CircleAlert, RefreshCw, WifiOff } from 'lucide-react';
import { AgentMark } from '../../teams/identity';
import { StateTag } from '../ProjectsView';
import { idSlot } from '../words';
import { changeWords, segments, type ChangeState, type ReadState, type RoomProblem, type Who } from './model';

/**
 * Small parts every room view shares (package 3E): a read's loading, problem and stale states with Try again, a change's
 * state line, a person or agent by name with their mark and short id, and untrusted text rendered as text.
 */

/** A problem in words, with what to do next and Try again; disconnected and refused look different (icon and words, not colour alone). */
export function ProblemNote({ problem, onRetry, stale, what, compact }: { problem: RoomProblem; onRetry?: () => void; stale?: boolean; what: string; compact?: boolean }) {
  const Icon = problem.kind === 'disconnected' ? WifiOff : CircleAlert;
  const head = stale
    ? `Showing what was read last: the newest read of ${what} did not work.`
    : problem.kind === 'disconnected' ? `${what[0]!.toUpperCase()}${what.slice(1)} cannot be read now.` : `${what[0]!.toUpperCase()}${what.slice(1)} could not be read.`;
  return <div className={`rm-note ${problem.kind === 'disconnected' ? 'off' : stale ? 'stale' : 'bad'}`} role={stale ? 'status' : 'alert'}>
    <Icon size={14} aria-hidden />
    <div className="grow">
      {/* compact: beside the main view, which says the whole of it; here only that it could not be read */}
      <p><b>{head}</b>{compact ? null : <> {problem.message}</>}</p>
      {problem.next && !compact ? <p className="faint">{problem.next}</p> : null}
    </div>
    {onRetry ? <button className="btn sm" onClick={onRetry}><RefreshCw size={12} aria-hidden /> Try again</button> : null}
  </div>;
}

/**
 * A read's states before its content: loading (nothing read yet), the problem with no value, or the content with a stale
 * note above it when the newest read failed. `children` renders the value, including its own empty state.
 */
export function ReadView<T>({ state, what, onRetry, children, compact }: { state: ReadState<T> | undefined; what: string; onRetry: () => void; children: (value: T) => ReactNode; compact?: boolean }) {
  if (!state) return <p className="rm-quiet" role="status">Reading {what}…</p>;
  if (state.value === undefined) return state.problem ? <ProblemNote problem={state.problem} onRetry={onRetry} what={what} compact={compact} /> : <p className="rm-quiet" role="status">Reading {what}…</p>;
  return <>
    {state.problem ? <ProblemNote problem={state.problem} onRetry={onRetry} stale what={what} compact={compact} /> : null}
    {children(state.value)}
  </>;
}

/** Where the person's last change stands, said as it changes (pending, sent, accepted are each their own words). */
export function ChangeLine({ state, onDismiss }: { state: ChangeState | null; onDismiss?: () => void }) {
  if (!state) return <p className="rm-change" role="status" aria-live="polite" />;
  const w = changeWords(state);
  return <p className={`rm-change ${w.tone}`} role="status" aria-live="polite">
    <StateTag tone={w.tone} label={w.label} />{w.next ? <span className="faint"> {w.next}</span> : null}
    {onDismiss && state.step !== 'sending' ? <button className="btn sm ghost" onClick={onDismiss}>Dismiss</button> : null}
  </p>;
}

/** A person or an agent: their mark, the name the routes gave and the short id; an agent says whose it is. */
export function WhoName({ who, quiet }: { who: Pick<Who, 'id' | 'label' | 'short' | 'kind' | 'you' | 'ownerLabel'>; quiet?: boolean }) {
  return <span className={`rm-who${quiet ? ' quiet' : ''}`}>
    <AgentMark slot={idSlot(who.id)} label={who.label} />
    <b>{who.label}</b>
    {who.you ? <span className="faint">you</span> : null}
    {who.kind === 'agent' ? <span className="rm-agent-tag">{`agent · ${who.ownerLabel ?? 'someone'}’s`}</span> : null}
    <code className="faint" title={who.id}>{who.short}</code>
  </span>;
}

/** Untrusted text as text: links (http and https only) open through the app's external-link handling; mentions are marked. */
export function TextBody({ text, mentioned, me }: { text: string; mentioned?: readonly Who[]; me?: string | null }) {
  return <>{segments(text, mentioned).map((s, i) => {
    if (s.kind === 'link') return <a key={i} href={s.href} target="_blank" rel="noreferrer noopener" title={s.href}>{s.text}</a>;
    if (s.kind === 'mention') return <span key={i} className={`rm-mention${s.who.id === me ? ' me' : ''}`} title={`${s.who.kind === 'agent' ? 'Agent' : 'Person'} ${s.who.short}`}>{s.text}</span>;
    return <span key={i}>{s.text}</span>;
  })}</>;
}

/** Arrow keys between the buttons of a list (a roving list of rows); Home and End to the ends. */
export function onRowsKeyDown(e: KeyboardEvent<HTMLElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-row]'));
  if (!rows.length) return;
  const i = rows.findIndex((r) => r === e.target || r.contains(e.target as Node));
  if (i < 0 && e.key !== 'Home' && e.key !== 'End') return;
  e.preventDefault();
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1);
  rows[next]?.focus();
}
