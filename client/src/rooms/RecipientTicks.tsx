import { useEffect, useRef } from 'react';
import { RadioTower } from 'lucide-react';
import { AgentMark } from '../teams/identity';

/**
 * Tick boxes in place of @ (the owner, 2026-11-13). The composer of a shared room or a team conversation shows a
 * box per active participant, in roster order, and one for the team's external Orchestrator (Aura) where it has one. Every
 * agent starts ticked (his choice), and with all of them ticked a message goes exactly as one with nothing chosen did:
 * on an open floor to everyone, each deciding whether to reply; on an addressed floor the room's default recipients start
 * ticked instead, as they were its recipients before. Unticking narrows the message to the ticked agents, who answer it.
 * Aura's box starts ticked and goes with Everyone (the owner, the same day: "Aura needs to be attached to everyone"); unticking it
 * alone leaves her out. The text goes as written: an @handle in it addresses nobody. Display and choice only: nothing here sends.
 */
export interface TickPerson {
  id: string; handle: string;
  /** Its name as the room shows it (its callsign, or @handle). */
  name: string; role?: string; slot: number;
  /** A paused agent cannot be ticked; it drops out until it is resumed. */
  paused?: boolean;
}
export interface TickOrchestrator { id: string; name: string; platform: string }
/** What the owner changed: the agents he unticked (none means everyone), and Aura's box (ticked unless he unticked it). Kept while the conversation is open. */
export interface Ticks { unticked?: readonly string[]; orchestrator?: boolean }
export interface TickRead {
  /** Active, unpaused participants, in roster order. */
  tickable: string[];
  ticked: string[];
  unticked: string[];
  /** Every tickable agent is ticked. */
  everyone: boolean;
  orchestrator: boolean;
  /** Everyone and, where the team has one, its external Orchestrator too: what the Everyone box shows. */
  all: boolean;
  /** Nobody at all: Send is off. */
  nobody: boolean;
}

/** The ticks as they stand: a newcomer is ticked; a paused agent drops out; on an addressed floor the defaults start ticked. */
export function readTicks(people: readonly TickPerson[], ticks: Ticks, room: { open: boolean; defaults: readonly string[]; external?: string }): TickRead {
  const tickable = people.filter((p) => !p.paused).map((p) => p.id);
  const unticked = ticks.unticked ? [...ticks.unticked] : room.open ? [] : tickable.filter((id) => !room.defaults.includes(id));
  const ticked = tickable.filter((id) => !unticked.includes(id));
  const orchestrator = !!room.external && ticks.orchestrator !== false;
  const everyone = tickable.length > 0 && ticked.length === tickable.length;
  return { tickable, ticked, unticked, everyone, orchestrator, all: everyone && (!room.external || orchestrator), nobody: !ticked.length && !orchestrator };
}

export const toggleTick = (ticks: Ticks, read: TickRead, id: string): Ticks => ({ ...ticks, unticked: read.unticked.includes(id) ? read.unticked.filter((x) => x !== id) : [...read.unticked, id] });
/** The one control for everyone: ticks every agent and Aura (the same as never having unticked), or unticks them all. */
export const tickEveryone = (ticks: Ticks, people: readonly TickPerson[], on: boolean): Ticks => ({ ...ticks, unticked: on ? [] : people.map((p) => p.id), orchestrator: on });
/** One teammate alone (the inspector's Request changes names its owner); undefined when it cannot be ticked here. */
export function tickOnly(people: readonly TickPerson[], handle: string): Ticks | undefined {
  const p = people.find((x) => x.handle === handle && !x.paused);
  return p ? { unticked: people.filter((x) => x.id !== p.id).map((x) => x.id), orchestrator: false } : undefined;
}

/** What the send carries: no recipients when everyone is ticked on an open floor (each decides), else the ticked agents. */
export function sendTargets(read: TickRead, open: boolean, external?: string): { recipients?: string[]; externalMentions?: string[] } {
  return { ...(open && read.everyone ? {} : { recipients: read.ticked }), ...(read.orchestrator && external ? { externalMentions: [external] } : {}) };
}

/** Who a message goes to, in words: for Send's title and the placeholder; the note beside the boxes only when nobody is ticked. */
export function sendWords(read: TickRead, people: readonly TickPerson[], open: boolean, orchestrator?: TickOrchestrator): { send: string; placeholder: string; note?: string } {
  if (read.nobody) return { send: 'Tick at least one agent to send this message', placeholder: 'Tick who this goes to, then write…', note: 'Tick at least one to send' };
  const names = read.ticked.map((id) => people.find((p) => p.id === id)?.name ?? id), ext = read.orchestrator && orchestrator ? orchestrator.name : '';
  if (open && read.everyone) return { send: `Send to everyone here${ext ? ` and ${ext}` : ''} (Enter): each decides whether to reply`, placeholder: 'Message everyone here…' };
  const parts = [...(names.length > 3 ? [`${names.length} agents`] : names), ...(ext ? [ext] : [])];
  const who = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? '';
  return { send: `Send to ${who} (Enter)`, placeholder: `Message ${who}…` };
}

export interface RecipientTicksProps {
  people: readonly TickPerson[]; read: TickRead; orchestrator?: TickOrchestrator; disabled?: boolean; note?: string;
  onToggle: (id: string) => void; onEveryone: (on: boolean) => void; onOrchestrator: (on: boolean) => void;
}

/** The row of boxes, above the message box: Everyone, each agent (its mark, name and role), then Aura. Native checkboxes. */
export function RecipientTicks({ people, read, orchestrator, disabled, note, onToggle, onEveryone, onOrchestrator }: RecipientTicksProps) {
  const all = useRef<HTMLInputElement>(null), some = !read.all && (read.ticked.length > 0 || read.orchestrator);
  useEffect(() => { if (all.current) all.current.indeterminate = some; }, [some]);
  return <div className="room-ticks" role="group" aria-label="Send to">
    <span className="room-ticks-to" aria-hidden>To</span>
    <label className="room-tick everyone" title={`${read.all ? 'Untick' : 'Tick'} every agent${orchestrator ? ` and ${orchestrator.name}` : ''}`}>
      <input ref={all} type="checkbox" checked={read.all} disabled={disabled || (!read.tickable.length && !orchestrator)} onChange={(e) => onEveryone(e.target.checked)} aria-label={`Send to every agent here${orchestrator ? ` and ${orchestrator.name}` : ''}`} />
      <span className="room-tick-name">Everyone</span>
    </label>
    {people.map((p) => <label key={p.id} className={`room-tick${p.paused ? ' off' : ''}`} title={p.paused ? `${p.name} is paused and receives nothing until it is resumed in the team's roster.` : `${p.name} · @${p.handle}${p.role ? ` · ${p.role}` : ''}`}>
      <input type="checkbox" checked={!p.paused && read.ticked.includes(p.id)} disabled={disabled || !!p.paused} onChange={() => onToggle(p.id)} aria-label={`Send to @${p.handle}, ${p.role ?? 'Participant'}${p.paused ? ' (paused)' : ''}`} />
      <AgentMark slot={p.slot} />
      <span className="room-tick-name">{p.name}</span>
      {p.role ? <span className="room-tick-role">{p.role}</span> : null}
      {p.paused ? <span className="room-tick-role">paused</span> : null}
    </label>)}
    {orchestrator ? <label className="room-tick ext" title={`${orchestrator.name} leads this team (${orchestrator.platform}, through the MCP gateway). ${orchestrator.name} is notified only while a matching message subscription is active.`}>
      <input type="checkbox" checked={read.orchestrator} disabled={disabled} onChange={(e) => onOrchestrator(e.target.checked)} aria-label={`Send to @${orchestrator.id}, Orchestrator (${orchestrator.platform}, via MCP)`} />
      <RadioTower size={11} aria-hidden />
      <span className="room-tick-name">{orchestrator.name}</span>
      <span className="room-tick-role">Orchestrator · via MCP</span>
    </label> : null}
    {note ? <span className={`room-ticks-note${read.nobody ? ' none' : ''}`} role="status">{note}</span> : null}
  </div>;
}
