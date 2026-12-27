import { useState, type ReactNode } from 'react';
import { CircleAlert, RefreshCw } from 'lucide-react';
import type { CollabPersonView } from '@shared/collab/api';
import { Modal } from '../../components/ui';
import { useShared } from '../../queries/shared';
import { detailQuery } from '../data';
import type { Refusal } from '../flows';
import { IdChip, PersonName, StateTag } from '../ProjectsView';
import { durabilityWords, refusalNext } from './words';
import '../shared-projects.css';
import './tabs.css';

/**
 * Pieces the P3 tabs share. A read's loading, failed, empty and stale states; a refusal said with its next step; a person
 * by the name they chose beside their short id (never the name alone, as 3A shows members); a device by its short id; how
 * a change stands; and the one confirmation every destructive action goes through, which names what will happen, starts
 * on Cancel and has no key that confirms it.
 */

/** The people of a project as this PC knows them (3A's detail read), and which of them is this PC's person. */
export function usePeople(projectId: string, visible = true): { people: Map<string, CollabPersonView>; me: string | null; known: boolean } {
  const { data } = useShared(detailQuery(projectId), visible);
  return peopleOf(data?.people ?? null);
}
export function peopleOf(list: CollabPersonView[] | null): { people: Map<string, CollabPersonView>; me: string | null; known: boolean } {
  const people = new Map<string, CollabPersonView>();
  for (const p of list ?? []) people.set(p.personId, p);
  return { people, me: list?.find((p) => p.you)?.personId ?? null, known: list !== null };
}

/** A person: the name they chose and their short id when the project lists them, else the short id alone. */
export function Who({ personId, people, me, compact }: { personId: string; people: Map<string, CollabPersonView>; me?: string | null; compact?: boolean }) {
  const p = people.get(personId);
  // in a dense row: the name and the short id only (the "chose this name" mark is in the tooltip)
  if (p && compact) return <span className="shp-name" title={p.label ? 'The name this person chose for themselves. It is not checked.' : undefined}>{p.label ? <b>{p.label}</b> : null}<IdChip id={personId} kind="person" {...(p.you ? { extra: 'you' } : {})} /></span>;
  if (p) return <PersonName person={p} />;
  return <IdChip id={personId} kind="person" {...(me === personId ? { extra: 'you' } : {})} />;
}

/** A device by its short id, with "this PC" when it is this one. */
export function Device({ deviceId, here }: { deviceId: string; here?: boolean }) {
  return <IdChip id={deviceId} kind="device" {...(here ? { extra: 'this PC' } : {})} />;
}

/** A refusal: the service's own sentence, then what to do next. Dismissable; said to screen readers at once. */
export function RefusalBanner({ refusal, onDismiss }: { refusal: Refusal | null; onDismiss?: () => void }) {
  if (!refusal) return null;
  const next = refusalNext(refusal.code);
  return <div className="shp-banner bad p3-refusal" role="alert">
    <CircleAlert size={14} aria-hidden />
    <span className="grow"><span>{refusal.message}</span>{next ? <span className="p3-next"> {next}</span> : null}</span>
    {onDismiss ? <button className="btn sm ghost" onClick={onDismiss}>Dismiss</button> : null}
  </div>;
}

/** How a change the person made stands: accepted by the host, or still pending (with the words for which). */
export function Standing({ durability, what }: { durability: string | undefined; what: string }) {
  const d = durabilityWords(durability);
  return <p className={`p3-standing${d.pending ? ' pending' : ''}`} role="status"><StateTag tone={d.pending ? 'busy' : 'ok'} label={d.pending ? 'Pending' : 'Accepted'} /> {what}: {d.label}.</p>;
}

/**
 * A read on screen: loading the first time, the error with Try again when nothing was ever read, the last value with a
 * quiet "could not refresh" line when a later read failed, and the empty words when there is nothing.
 */
export function ReadState<T>({ read, what, empty, isEmpty, onRetry, children }: { read: { data?: T; error?: string }; what: string; empty?: ReactNode; isEmpty?: (d: T) => boolean; onRetry: () => void; children: (data: T) => ReactNode }) {
  if (read.data === undefined) {
    if (read.error) return <div className="p3-state" role="alert">
      <p className="shp-error">Could not read {what}: {read.error}</p>
      <button className="btn sm" onClick={onRetry}><RefreshCw size={12} aria-hidden /> Try again</button>
    </div>;
    return <p className="shp-quiet p3-state" role="status" aria-live="polite">Reading {what}…</p>;
  }
  return <>
    {read.error ? <p className="shp-stale" role="status">Could not refresh {what} ({read.error}). Showing what was last read. <button className="btn sm ghost" onClick={onRetry}>Try again</button></p> : null}
    {empty !== undefined && isEmpty?.(read.data) ? <div className="p3-empty">{empty}</div> : children(read.data)}
  </>;
}

export interface DangerProps {
  title: string;
  /** What will happen, one line each, in plain words. */
  effects: readonly string[];
  /** What it will not do (copies elsewhere, membership kept): said beside the effects. */
  limits?: readonly string[];
  confirmLabel: string;
  /** A name the person types exactly before the button works (delete). */
  typeToConfirm?: string;
  children?: ReactNode;
  /** Extra conditions on the button (a choice not made yet). */
  blocked?: string | null;
  busy?: boolean;
  refusal?: Refusal | null;
}

/** The body of the confirmation, pure for the tests. */
export function DangerBody({ effects, limits, typeToConfirm, typed, onTyped, children, refusal }: DangerProps & { typed: string; onTyped: (v: string) => void }) {
  return <div className="p3-danger">
    <h4>What happens</h4>
    <ul className="p3-effects">{effects.map((e) => <li key={e}>{e}</li>)}</ul>
    {limits?.length ? <><h4>What it does not do</h4><ul className="p3-effects quiet">{limits.map((e) => <li key={e}>{e}</li>)}</ul></> : null}
    {children}
    {typeToConfirm ? <div className="field">
      <label className="label" htmlFor="p3-danger-name">Type the project’s name, <b>{typeToConfirm}</b>, to confirm</label>
      <input id="p3-danger-name" className="input" value={typed} onChange={(e) => onTyped(e.target.value)} autoComplete="off" spellCheck={false} />
    </div> : null}
    <RefusalBanner refusal={refusal ?? null} />
  </div>;
}

/**
 * The confirmation for a destructive action: asked once, it names what will happen, focus starts on Cancel, Enter in it
 * does nothing, and the action needs a click (or Space on the button itself after moving to it) on its own button.
 */
export function DangerDialog(props: DangerProps & { onConfirm: () => void; onClose: () => void }) {
  const [typed, setTyped] = useState('');
  const ready = (!props.typeToConfirm || typed === props.typeToConfirm) && !props.blocked && !props.busy;
  return <Modal title={props.title} size="narrow" onClose={props.onClose} footer={<>
    {props.blocked ? <span className="p3-foot-note">{props.blocked}</span> : null}
    <span className="grow" />
    <button className="btn ghost" data-autofocus onClick={props.onClose}>Cancel</button>
    <button className="btn danger" disabled={!ready} onClick={() => ready && props.onConfirm()} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}>{props.busy ? 'Working…' : props.confirmLabel}</button>
  </>}>
    <DangerBody {...props} typed={typed} onTyped={setTyped} />
  </Modal>;
}
