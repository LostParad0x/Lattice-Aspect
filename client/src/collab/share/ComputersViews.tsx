import { useId, useState } from 'react';
import { Cpu, HardDrive, Share2, Square } from 'lucide-react';
import type { CollabPersonView } from '@shared/collab/api';
import { COMPUTE_JOBS, type ComputeJob } from '@shared/collab/share';
import type { ComputePerson, GuestWork, OwnComputer, SharedWithMe } from '@shared/compute';
import { StateTag } from '../ProjectsView';
import { Who } from '../tabkit/ui';
import { JOB_WORDS, SHARED_STATE_WORDS, listWords, madeFor, minutesSince } from './words';

/**
 * The Computers tab's screens (2026-12-22, docs/SHARED-COMPUTE.md), pure: everything comes in as props. The owner ticks what
 * one person may use and on which computers; what is ticked is what is sent, so a computer added later is shared with nobody
 * until its owner ticks it too.
 */
type People = Map<string, CollabPersonView>;
const nameOf = (people: People, id: string): string => people.get(id)?.label || 'this person';
/** The computers a grant names, as ticks: "all" (from an earlier choice) is every one there is now. */
export const ticksOf = (own: readonly OwnComputer[], held?: ComputePerson): string[] => own.map((c) => c.id).filter((id) => !held || held.computers === 'all' || held.computers.includes(id));

/** What one of this person's computers can do for someone right now. */
export function canDo(c: OwnComputer): string {
  const parts = [...(c.pictures ? ['pictures and video'] : []), ...c.text];
  return parts.length ? parts.join(' · ') : 'nothing is set up or running there now';
}

export interface PersonRowProps {
  person: CollabPersonView;
  people: People;
  me: string | null;
  own: readonly OwnComputer[];
  held?: ComputePerson;
  busy?: boolean;
  /** Open from the start (tests, and a person just invited for this). */
  startOpen?: boolean;
  /** No job at all takes it back. */
  onLet: (jobs: ComputeJob[], computers: string[]) => void;
}
/** One member: what they may use, and the press that lets them or takes it back. */
export function PersonRow({ person, people, me, own, held, busy, startOpen, onLet }: PersonRowProps) {
  const now = () => ({ jobs: held?.jobs ?? [...COMPUTE_JOBS], on: ticksOf(own, held) });
  // the ticks while the row is open; what others see changes only when they are sent
  const [draft, setDraft] = useState<{ jobs: ComputeJob[]; on: string[] } | null>(startOpen ? now : null);
  const id = useId(), name = nameOf(people, person.personId), begin = () => setDraft(now());
  const flip = <T extends string>(list: T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const where = held ? own.filter((c) => held.computers === 'all' || held.computers.includes(c.id)).map((c) => c.label) : [];
  return <li className={`p3-share cmp-person${held ? ' selected' : ''}`}>
    <div className="p3-row-head">
      <Who personId={person.personId} people={people} me={me} />
      <StateTag tone={held ? 'ok' : 'idle'} label={held ? 'May use them' : 'Not shared'} />
      <span className="grow" />
      {draft ? null : held ? <>
        <button className="btn sm" onClick={begin} disabled={busy} aria-expanded={false}>Change…</button>
        <button className="btn sm ghost" onClick={() => onLet([], [])} disabled={busy}><Square size={11} aria-hidden /> Stop sharing</button>
      </> : <button className="btn sm primary" onClick={begin} disabled={busy || !own.length} aria-expanded={false}><Share2 size={12} aria-hidden /> Share my computers…</button>}
    </div>
    {held && !draft ? <p className="p3-note">{listWords(COMPUTE_JOBS.filter((j) => held.jobs.includes(j)).map((j) => JOB_WORDS[j].label))} on {where.length ? listWords(where) : 'no computer that is here now'}.</p> : null}
    {draft ? <div className="shp-form cmp-form">
      <fieldset className="shp-fieldset"><legend className="label">What may {name} use them for?</legend>
        {COMPUTE_JOBS.map((j) => <label key={j} className="shp-choice"><input type="checkbox" checked={draft.jobs.includes(j)} disabled={busy} onChange={() => setDraft({ ...draft, jobs: flip(draft.jobs, j) })} /><span><b>{JOB_WORDS[j].label}</b> <span className="p3-detail">{JOB_WORDS[j].about}</span></span></label>)}
      </fieldset>
      <fieldset className="shp-fieldset"><legend className="label">Which computers?</legend>
        {own.map((c) => <label key={c.id} className="shp-choice" htmlFor={`${id}-${c.id}`}><input id={`${id}-${c.id}`} type="checkbox" checked={draft.on.includes(c.id)} disabled={busy} onChange={() => setDraft({ ...draft, on: flip(draft.on, c.id) })} /><span><b>{c.label}</b>{c.card ? ` · ${c.card}` : ''} <span className="p3-detail">Now: {canDo(c)}</span></span></label>)}
      </fieldset>
      <p className="faint">{name} sends a description, a picture or a conversation, the work is done here, and the result goes back. They can’t see your files or your screen, open a program here, or reach anything else on your network. Your own work goes first, and nothing of yours is stopped to make room. If ComfyUI isn’t running, their picture starts it, and it is stopped again afterwards.</p>
      <div className="tl-row">
        <button className="btn sm ghost" onClick={() => setDraft(null)}>Cancel</button>
        <button className="btn sm primary" disabled={busy || !draft.jobs.length || !draft.on.length} onClick={() => { onLet(COMPUTE_JOBS.filter((j) => draft.jobs.includes(j)), draft.on); setDraft(null); }}>{held ? 'Save' : `Share with ${name}`}</button>
      </div>
    </div> : null}
  </li>;
}

/** What runs on this person's computers for others now, each with Stop. */
export function WorkList({ work, people, me, busy, now = Date.now(), onStop }: { work: readonly GuestWork[]; people: People; me: string | null; busy: string | null; now?: number; onStop: (id: string) => void }) {
  if (!work.length) return <p className="faint">Nothing is running for anyone.</p>;
  return <ul className="p3-shares">{work.map((w) => <li key={w.id} className="p3-share">
    <div className="p3-row-head">
      <Cpu size={14} aria-hidden />
      <span className="cmp-what"><b className="p3-label">{madeFor(w)}</b> for <Who personId={w.personId} people={people} me={me} compact /></span>
      <StateTag tone={w.state === 'making' ? 'busy' : 'idle'} label={w.state === 'making' ? 'Under way' : 'Waiting'} />
      <span className="grow" />
      <button className="btn sm" onClick={() => onStop(w.id)} disabled={busy === w.id}><Square size={11} aria-hidden /> Stop</button>
    </div>
    <p className="p3-note">{w.what} on {w.where} · {minutesSince(w.since, now)}</p>
  </li>)}</ul>;
}

/** One person's computers, as they are shared with this one. */
export function SharedCard({ item, people, me }: { item: SharedWithMe; people: People; me: string | null }) {
  const own = item.personId === me, state = SHARED_STATE_WORDS[item.state], places = item.offer?.places ?? [], text = item.offer?.text ?? [];
  const drawn = item.jobs.filter((j) => j !== 'text');
  return <li className="p3-share">
    <div className="p3-row-head">
      <HardDrive size={14} aria-hidden />
      {own ? <b className="p3-label">Your other PC</b> : <Who personId={item.personId} people={people} me={me} />}
      <StateTag tone={state.tone} label={state.label} />
    </div>
    <p className="p3-note">You may use {own ? 'it' : 'their computers'} for {listWords(COMPUTE_JOBS.filter((j) => item.jobs.includes(j)).map((j) => JOB_WORDS[j].label.toLowerCase()))}.</p>
    {item.detail ? <p className="p3-note">{item.detail}</p> : null}
    {drawn.length && places.length ? <dl className="p3-facts">{places.map((p) => <div key={p.id} className="cmp-fact"><dt>{p.label}</dt><dd>{p.card ? `${p.card}. ` : ''}{p.ready ? (p.busy ? 'Busy now: yours would wait.' : 'Ready.') : p.note ?? 'Not ready.'}</dd></div>)}</dl> : null}
    {item.jobs.includes('text') && text.length ? <dl className="p3-facts">{text.map((t) => <div key={t.id} className="cmp-fact"><dt>{t.label}</dt><dd>{t.model}{t.context ? `, ${Math.round(t.context / 1024)}k context` : ''}</dd></div>)}</dl> : null}
    {item.state === 'ready' && ((drawn.length && !places.length) || (item.jobs.includes('text') && !text.length)) ? <p className="p3-note">{item.jobs.includes('text') && !text.length ? 'No model is running there now. ' : ''}{drawn.length && !places.length ? 'Nothing there makes pictures or video now.' : ''}</p> : null}
  </li>;
}
