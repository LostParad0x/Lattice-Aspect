import { CircleAlert, RefreshCw } from 'lucide-react';
import type { CollabPersonView } from '@shared/collab/api';
import type { SourceActor } from '@shared/collab/source';
import { IdChip, PersonName, StateTag } from '../ProjectsView';
import { shortId } from '../words';
import { PROPOSAL_WORDS, shortOid, type ProposalState } from './words';
import type { SourceRefusal } from './flows';

/**
 * Small pieces the source tab draws in several places (package P2). Untrusted text (titles, bodies, comments, an engine's
 * sentence) is always rendered as React text, never as markup.
 */

export type People = ReadonlyArray<Pick<CollabPersonView, 'personId' | 'label' | 'labelHint' | 'you' | 'devices'>> | null;

/** A person by the name they chose beside their short id (3A's PersonName), or by short id when the members are not known. */
export function Person({ id, people }: { id: string; people: People }) {
  const p = people?.find((x) => x.personId === id);
  return p ? <PersonName person={p} /> : <IdChip id={id} kind="person" />;
}

/** Who made something: the person, their device (this PC when it is), and the agent when an agent did it on their behalf. */
export function ActorLabel({ actor, people }: { actor: SourceActor; people: People }) {
  const thisPc = !!people?.some((p) => p.devices.some((d) => d.thisDevice && d.deviceId === actor.deviceId));
  return <span className="src-actor">
    {actor.agent ? <span className="src-agent" title={`Agent ${actor.agent.localAgentId}`}>Agent <code>{actor.agent.localAgentId}</code> for</span> : null}
    <Person id={actor.personId} people={people} />
    <span className="faint">{thisPc ? 'on this PC' : <>on device <code title={actor.deviceId}>{shortId(actor.deviceId)}</code></>}</span>
  </span>;
}

export function ProposalTag({ state }: { state: ProposalState }) {
  const w = PROPOSAL_WORDS[state];
  return <span title={w.about}><StateTag tone={w.tone} label={w.label} /></span>;
}

/** A Git object id, short, with the whole id in the tooltip and read out as "commit" or "tree". */
export function Oid({ oid, kind = 'commit' }: { oid: string | null | undefined; kind?: 'commit' | 'tree' | 'blob' }) {
  return <code className="src-oid" title={oid ? `${kind} ${oid}` : undefined} aria-label={oid ? `${kind} ${shortOid(oid)}` : `no ${kind}`}>{shortOid(oid)}</code>;
}

/** A refusal: what happened, what the person can do, and the service's own sentence when it adds something. */
export function RefusalNote({ r, onRetry, onDismiss }: { r: SourceRefusal; onRetry?: () => void; onDismiss?: () => void }) {
  return <div className="shp-banner bad src-refusal" role="alert">
    <CircleAlert size={14} aria-hidden />
    <div className="grow">
      <b>{r.title}</b> {r.next}
      {r.message && r.message !== r.title && !r.message.startsWith(r.title.replace(/\.$/, '')) ? <div className="faint src-said">The service said: {r.message}</div> : null}
    </div>
    {onRetry ? <button type="button" className="btn sm" onClick={onRetry}><RefreshCw size={12} aria-hidden /> Try again</button> : null}
    {onDismiss ? <button type="button" className="btn ghost sm" onClick={onDismiss}>Dismiss</button> : null}
  </div>;
}

/** When, in the viewer's own clock (the log orders by sequence; a time is only shown). */
export function When({ at }: { at: number }) {
  if (!at) return null;
  const d = new Date(at);
  return <time className="faint src-when" dateTime={d.toISOString()} title={d.toLocaleString()}>{d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>;
}
