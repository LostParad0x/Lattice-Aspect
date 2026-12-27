import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { CircleAlert, CloudOff, History, RefreshCw } from 'lucide-react';
import { rolePreset, ROLE_LABEL, type Capability, type Role } from '@shared/collab/access';
import type { CollabPersonView, CollabProjectDetail } from '@shared/collab/api';
import { DURABILITY_LABEL, type DurabilityState } from '@shared/collab/protocol';
import type { RoomActor } from '@shared/collab/room';
import { ApiError } from '../../api';
import { sharedQuery, useShared, type SharedQuery } from '../../queries/shared';
import { pushedInterval, pushedQuery, subscribeCollab } from '../../queries/live';
import { detailQuery } from '../data';
import { IdChip, StateTag } from '../ProjectsView';
import { shortId } from '../words';

/**
 * What the shared project's knowledge, decisions, artifacts and issues tabs have in common (package P1): who this person
 * is in the project, names for the actors the records carry, the states every flow shows (loading, refused, the engine
 * not running, this PC not connected, partial history), where a change stands (pending is never shown as accepted), and
 * the per-project queries the tabs read through. Everything a record says is shown as text: React never interprets it.
 */

// ---------------------------------------------------------------- queries

/**
 * One read per project and key, through the app's shared queries: fetched once however many views show it, polled while
 * one is on screen (5 s with the live stream down, 30 s with it up), and read again at once when the stream says the
 * project changed (knowledge, room and, since package W1, the work engine's events all arrive as a project change, so
 * with the stream up the poll is only a slow fallback).
 */
const MAX_KEPT = 64;
const kept = new Map<string, SharedQuery<unknown>>();
export function projectQuery<T>(projectId: string, key: string, fetcher: () => Promise<T>, gone?: (e: unknown) => boolean): SharedQuery<T> {
  const k = `${projectId} ${key}`;
  let q = kept.get(k) as SharedQuery<T> | undefined;
  if (!q) {
    if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value!);
    q = pushedQuery(sharedQuery(fetcher, () => pushedInterval(5_000, 30_000), gone ? { gone } : {}), (changed) => subscribeCollab((c) => { if (c.p === projectId || c.k === 'engine') changed(); }));
    kept.set(k, q as SharedQuery<unknown>);
  }
  return q;
}
/** After a change the person made: every read of that project's tabs again now. */
export function refreshProject(projectId: string): void {
  for (const [k, q] of kept) if (k.startsWith(`${projectId} `)) q.refresh();
}
export const notFound = (e: unknown) => e instanceof ApiError && e.status === 404;

// ---------------------------------------------------------------- who this person is here

export interface Me {
  detail: CollabProjectDetail | undefined;
  role: Role | null;
  personId: string | null;
  can: (c: Capability) => boolean;
  people: ReadonlyMap<string, CollabPersonView>;
  /** Not connected to the host: what is shown is this PC's copy, and changes wait or are refused. */
  disconnected: boolean;
  /** The project is not open on this PC (left, closed or ended): reads may still answer from the copy. */
  closed: boolean;
}

export function meOf(detail: CollabProjectDetail | undefined): Me {
  const role = detail?.memberRole ?? null;
  const preset = new Set(role ? rolePreset(role) : []);
  const people = new Map((detail?.people ?? []).map((p) => [p.personId, p]));
  const you = detail?.people?.find((p) => p.you)?.personId ?? null;
  const disconnected = !!detail && !detail.thisDeviceHosts && detail.open && detail.state !== 'connected';
  return { detail, role, personId: you, can: (c) => preset.has(c), people, disconnected, closed: !!detail && (!detail.open || !!detail.ended) };
}

export function useMe(projectId: string): Me {
  const { data } = useShared(detailQuery(projectId));
  return meOf(data);
}

/** The role's line in a sentence, for a control the role does not allow: the host would refuse it, so it is not offered. */
export const roleCannot = (role: Role | null, what: string) => `${role ? `As ${ROLE_LABEL[role].toLowerCase()}` : 'Without a role here'} you cannot ${what} in this project.`;

// ---------------------------------------------------------------- names for actors

/** A person by the name they chose (marked as theirs) beside their short id, or the short id alone. */
export function PersonLabel({ personId, people }: { personId: string | null | undefined; people: ReadonlyMap<string, CollabPersonView> }) {
  const p = personId ? people.get(personId) : undefined;
  return <span className="ckt-actor">{p?.label ? <b title="The name this person chose for themselves. It is not checked.">{p.label}</b> : null}{p?.you ? <span className="faint">you</span> : null}<IdChip id={personId ?? null} kind="person" /></span>;
}

/** Who did something: a person, or an agent and the person who owns it (an agent is never shown as a person). */
export function ActorLabel({ actor, people, device }: { actor: Pick<RoomActor, 'personId' | 'deviceId' | 'agent'>; people: ReadonlyMap<string, CollabPersonView>; device?: boolean }) {
  return <span className="ckt-actor">
    {actor.agent ? <><span className="ckt-agent" title={`Agent ${actor.agent.localAgentId} on device ${shortId(actor.agent.deviceId)}`}>Agent <code>{actor.agent.localAgentId}</code></span><span className="faint">of</span></> : null}
    <PersonLabel personId={actor.personId} people={people} />
    {device ? <span className="faint">on</span> : null}
    {device ? <IdChip id={actor.deviceId} kind="device" /> : null}
  </span>;
}

/** A plain-text name for an actor (screen-reader labels and confirm sentences). */
export function actorWords(actor: Pick<RoomActor, 'personId' | 'agent'>, people: ReadonlyMap<string, CollabPersonView>): string {
  const p = people.get(actor.personId);
  const person = p?.you ? 'you' : p?.label ? `${p.label} (${shortId(actor.personId)})` : shortId(actor.personId);
  return actor.agent ? `agent ${actor.agent.localAgentId} of ${person}` : person;
}

export const dateWords = (at: number | null | undefined): string => (at ? new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'not known');

// ---------------------------------------------------------------- refusals in words

export interface Refusal { title: string; message: string; next: string | null; code: string | null; current?: unknown }

/** What a refused read or change means to the person, from the route's code; the service's own sentence first. */
export function refusalOf(error: unknown): Refusal {
  if (error instanceof ApiError) {
    const code = error.code ?? null;
    const current = (error.payload as { current?: unknown } | undefined)?.current;
    return { title: REFUSAL_TITLE[code ?? ''] ?? 'Refused', message: error.message, next: refusalNext(code), code, ...(current !== undefined ? { current } : {}) };
  }
  if (error instanceof TypeError) return { title: 'Not connected to Lattice Aspect', message: 'The page could not reach Lattice Aspect’s service on this PC.', next: 'Nothing was changed. It is tried again by itself. If the app was restarted, reload the page.', code: 'OFFLINE' };
  return { title: 'Something went wrong', message: (error as Error)?.message ?? String(error), next: 'Nothing was changed. Try again.', code: null };
}

const REFUSAL_TITLE: Record<string, string> = {
  ENGINE_NOT_RUNNING: 'The Shared projects engine is not running', ENGINE_TIMEOUT: 'No answer in time', ENGINE_FAILED: 'The engine could not do that',
  NOT_OPEN: 'This project is not open on this PC', NOT_JOINED: 'Not joined yet', ACCESS_REMOVED: 'Access removed', IDENTITY_NEEDED: 'No identity yet',
  NOT_FOUND: 'Not found', NOT_ALLOWED: 'Not allowed', READ_ONLY: 'Read-only', CONFLICT: 'It changed since you read it', NO_CHANGE: 'Nothing to change',
  LIMIT: 'At the limit', KEY_REUSED: 'Already sent', IN_DOUBT: 'Not known yet whether the host accepted it', BAD_REQUEST: 'Not valid', FORBIDDEN: 'Refused',
  REJECTED: 'Not accepted', EXISTS: 'Already exists', NO_LOCAL_FOLDER: 'No folder on this PC', PATH_REFUSED: 'That path is refused', FILE_CHANGED: 'The file changed while it was read',
  LOCAL_CHANGES: 'Your own file is in the way', NOT_HERE: 'Not on this PC', CORRUPT: 'Damaged copy', DISK_SPACE: 'Not enough disk space', QUOTA: 'Over the project’s storage limit',
  TOO_LARGE: 'Too large', UNSUPPORTED: 'No preview for this kind of file', NOT_LIVE: 'That document has no text here yet', OFFLINE: 'Not connected to Lattice Aspect',
};

export function refusalNext(code: string | null): string | null {
  switch (code) {
    case 'ENGINE_NOT_RUNNING': return 'Open Shared projects › Connection › Diagnostics to see why. Nothing was changed.';
    case 'ENGINE_TIMEOUT': case 'IN_DOUBT': return 'Nothing is lost: try again and the same request is recognised, so it is not made twice.';
    case 'NOT_OPEN': return 'Open the project from its detail in Shared projects to sync again.';
    case 'NOT_JOINED': return 'Finish joining the project first.';
    case 'ACCESS_REMOVED': return 'The project’s owner removed your access. What this PC already holds stays until you forget the project.';
    case 'IDENTITY_NEEDED': return 'Set up your identity in Shared projects › Identity first.';
    case 'NOT_ALLOWED': return 'Your role in this project does not allow it. An owner or maintainer can change your role.';
    case 'READ_ONLY': return 'A newer version of Lattice Aspect wrote this project. Update to change it here.';
    case 'CONFLICT': return 'Look at it as it is now, then make your change again.';
    case 'LIMIT': return 'The project holds as many of these as it may.';
    case 'FORBIDDEN': return 'Reload the page (the app may have restarted). Through remote access, make these changes on the PC.';
    case 'NO_LOCAL_FOLDER': return 'Attach this shared project to a local project with a folder, from its detail in Shared projects.';
    case 'LOCAL_CHANGES': return 'Keep your file, or choose Replace my file to put this version in its place.';
    case 'CORRUPT': return 'The damaged copy is never used. Fetch it again. Lattice Aspect checks every piece as it arrives.';
    case 'NOT_HERE': return 'Fetch it to this PC first.';
    case 'DISK_SPACE': return 'Free some space on this PC’s drive, then try again.';
    case 'QUOTA': return 'Ask the project’s owner about its storage limit.';
    default: return null;
  }
}

// ---------------------------------------------------------------- the states every flow shows

/** A read that has not answered yet, failed, or answered with nothing: each in words, with what to do next. */
export function ReadState({ what, error, loading, onRetry, children }: { what: string; error?: string | Refusal | null; loading?: boolean; onRetry?: () => void; children?: ReactNode }) {
  if (loading) return <p className="ckt-quiet" role="status">Reading {what}…</p>;
  if (error) {
    const r = typeof error === 'string' ? { title: `${what[0]!.toUpperCase()}${what.slice(1)} could not be read`, message: error, next: 'Nothing was changed. It’ll be read again automatically.', code: null } : error;
    return <div className="ckt-refused" role="alert">
      <p className="ckt-refused-title"><CircleAlert size={13} aria-hidden /> {r.title}</p>
      <p>{r.message}</p>
      {r.next ? <p className="faint">{r.next}</p> : null}
      {onRetry ? <div className="tl-row"><button className="btn sm" onClick={onRetry}><RefreshCw size={12} aria-hidden /> Read again</button></div> : null}
    </div>;
  }
  return children ? <>{children}</> : null;
}

/** The read's error as a refusal, from the shared query's message (it keeps only the text). */
export function readRefusal(message: string | undefined): Refusal | null {
  if (!message) return null;
  if (/engine is not running/i.test(message)) return { title: REFUSAL_TITLE.ENGINE_NOT_RUNNING!, message, next: refusalNext('ENGINE_NOT_RUNNING'), code: 'ENGINE_NOT_RUNNING' };
  if (/not open in this engine|not open/i.test(message)) return { title: REFUSAL_TITLE.NOT_OPEN!, message, next: refusalNext('NOT_OPEN'), code: 'NOT_OPEN' };
  if (/failed to fetch|networkerror|load failed/i.test(message)) return refusalOf(new TypeError(message));
  return null;
}

/**
 * Above every tab: this PC not connected to the host (the copy is shown; changes wait for the host or are refused), the
 * project not open here, and a history that starts at this device's first catch-up rather than the project's beginning.
 */
export function ProjectBanners({ me, partial }: { me: Me; partial?: boolean }) {
  return <>
    {me.closed ? <div className="ckt-banner" role="status"><CloudOff size={14} aria-hidden /><span>This project is not open on this PC. What is shown is this PC’s copy from when it was last synced. Open the project from Shared projects to sync and make changes.</span></div>
      : me.disconnected ? <div className="ckt-banner" role="status"><CloudOff size={14} aria-hidden /><span>Not connected to the host just now. What is shown is this PC’s copy. A change you make waits until the host accepts it, and is marked as waiting until then.</span></div> : null}
    {partial ? <div className="ckt-banner quiet" role="note"><History size={14} aria-hidden /><span>History on this PC starts when it first caught up with the project: earlier records are with the host, not here.</span></div> : null}
  </>;
}

/** Where a change stands once sent: accepted by the host, or still waiting (never shown as accepted before it is). */
export function durabilityWords(d: DurabilityState | string | undefined): { label: string; tone: 'ok' | 'busy' | 'bad' | 'warn' } {
  const label = (DURABILITY_LABEL as Record<string, string>)[d ?? ''] ?? (d ? String(d) : 'Not known');
  return { label, tone: d === 'accepted' ? 'ok' : d === 'rejected' ? 'bad' : d === 'reconcile' ? 'warn' : 'busy' };
}

/** A change's outcome next to the control that made it: pending, accepted or refused, said in words. */
export function Outcome({ outcome }: { outcome: ActionOutcome | null }) {
  if (!outcome) return null;
  if (outcome.kind === 'refused') return <div className="ckt-refused" role="alert"><p className="ckt-refused-title"><CircleAlert size={13} aria-hidden /> {outcome.refusal.title}</p><p>{outcome.refusal.message}</p>{outcome.refusal.next ? <p className="faint">{outcome.refusal.next}</p> : null}</div>;
  const d = durabilityWords(outcome.durability);
  return <p className="ckt-outcome" role="status"><StateTag tone={d.tone} label={d.label} />{outcome.note ? <span className="faint"> · {outcome.note}</span> : null}</p>;
}

export type ActionOutcome = { kind: 'done'; durability: string; note?: string } | { kind: 'refused'; refusal: Refusal };

/**
 * Runs one change at a time: busy while it runs, its outcome after (where it stands, or the refusal in words). A refusal
 * keeps the form as it was so the person can redo it; nothing is sent again by itself.
 */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const run = useCallback(async <T,>(label: string, fn: () => Promise<T>, after?: (r: T) => ActionOutcome | null): Promise<T | undefined> => {
    setBusy(label);
    setOutcome(null);
    try {
      const r = await fn();
      if (alive.current) setOutcome(after ? after(r) : { kind: 'done', durability: (r as { durability?: string })?.durability ?? 'accepted' });
      return r;
    } catch (e) {
      if (alive.current) setOutcome({ kind: 'refused', refusal: refusalOf(e) });
      return undefined;
    } finally {
      if (alive.current) setBusy(null);
    }
  }, []);
  return { busy, outcome, run, clear: () => setOutcome(null) };
}

/** A small segmented control of sub-views: a radio group, arrow keys move between them. */
export function SubViews<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<{ id: T; label: string; count?: number }>; onChange: (v: T) => void }) {
  return <div className="seg small ckt-subviews" role="radiogroup" aria-label={label} onKeyDown={(e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const i = options.findIndex((o) => o.id === value), n = options[(i + (e.key === 'ArrowRight' ? 1 : options.length - 1)) % options.length]!;
    e.preventDefault();
    onChange(n.id);
    (e.currentTarget.querySelector(`[data-id="${n.id}"]`) as HTMLElement | null)?.focus();
  }}>
    {options.map((o) => <button key={o.id} type="button" role="radio" data-id={o.id} aria-checked={value === o.id} aria-pressed={value === o.id} tabIndex={value === o.id ? 0 : -1} onClick={() => onChange(o.id)}>{o.label}{o.count !== undefined ? <span className="ckt-count">{o.count}</span> : null}</button>)}
  </div>;
}

/** Splits text marked with [brackets] (a search's matched words) into text and marks: never parsed as markup. */
export function Marked({ text }: { text: string }) {
  const parts = text.split(/(\[[^\]\n]{1,200}\])/g);
  return <>{parts.map((p, i) => (p.startsWith('[') && p.endsWith(']') && p.length > 2 ? <mark key={i}>{p.slice(1, -1)}</mark> : <span key={i}>{p}</span>))}</>;
}
