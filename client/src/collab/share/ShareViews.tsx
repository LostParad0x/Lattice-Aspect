import { useId } from 'react';
import { Eye, Hand, MonitorPlay, Square, SquareTerminal, Undo2 } from 'lucide-react';
import type { CollabPersonView } from '@shared/collab/api';
import type { TerminalAccess } from '@shared/collab/share';
import type { TerminalRecord } from '../../workspaces/api';
import { StateTag } from '../ProjectsView';
import { Device, Who } from '../tabkit/ui';
import type { PreviewItem, TerminalItem } from './api';
import { canTakeControl, canType, grantRows, isOwner, shareDown } from './flows';
import { ACCESS_WORDS, MINE_WORDS, PREVIEW_GRANT_ABOUT, labelProblem, linkWords, portProblem } from './words';

/**
 * The terminals and previews tabs' screens (package P3), pure: everything comes in as props. The owner's controls are live
 * only for the owner; everyone else sees what they may do and who holds input. A share's label is text, never markup.
 */

type People = Map<string, CollabPersonView>;

/** Who holds input control of a terminal, in words. */
export function HolderWords({ item, people, me }: { item: Pick<TerminalItem, 'holder' | 'owner'>; people: People; me: string | null }) {
  if (!item.holder) return <span>Nobody but <Who personId={item.owner} people={people} me={me} />, at their own PC</span>;
  return <span><Who personId={item.holder} people={people} me={me} /> holds input</span>;
}

export interface TerminalCardProps {
  item: TerminalItem;
  people: People;
  me: string | null;
  thisDevice: string | null;
  selected: boolean;
  busy?: boolean;
  onSelect: () => void;
  onGrant: (personId: string, access: TerminalAccess) => void;
  onReclaim: () => void;
  onStop: () => void;
  onControl: (take: boolean) => void;
}

/** One offered terminal: its label, owner, the device it runs on, who holds input, and the person's own part. */
export function TerminalCard({ item, people, me, thisDevice, selected, busy, onSelect, onGrant, onReclaim, onStop, onControl }: TerminalCardProps) {
  const down = shareDown(item);
  const owner = isOwner(item);
  const link = linkWords(item.watch);
  return <li className={`p3-share${selected ? ' selected' : ''}`} aria-current={selected || undefined}>
    <div className="p3-row-head">
      <SquareTerminal size={14} aria-hidden />
      <b className="p3-label">{item.label}</b>
      {down ? <StateTag tone="warn" label="Not available" /> : owner ? <StateTag tone="ok" label="Shared" /> : <StateTag tone={link.tone} label={item.watch ? link.label : MINE_WORDS[item.mine]} />}
      <span className="grow" />
      {!owner && !down ? <button className="btn sm" onClick={onSelect} aria-pressed={selected}><Eye size={12} aria-hidden /> {selected ? 'Watching' : 'Watch'}</button> : null}
    </div>
    <dl className="p3-facts">
      <dt>Offered by</dt><dd><Who personId={item.owner} people={people} me={me} /></dd>
      <dt>Runs on</dt><dd><Device deviceId={item.deviceId} here={item.offeredHere || item.deviceId === thisDevice} /></dd>
      <dt>Input</dt><dd><HolderWords item={item} people={people} me={me} /></dd>
      {!owner ? <><dt>You</dt><dd>{MINE_WORDS[item.mine]}</dd></> : null}
    </dl>
    {down ? <p className="p3-note">{down}</p> : null}
    {item.watch?.status === 'disconnected' && link.detail ? <p className="p3-note">{link.detail}</p> : null}
    {!owner && !down && item.watch?.status !== 'disconnected' ? <div className="tl-row p3-owner-actions">
      {canTakeControl(item, me) ? <button className="btn sm" onClick={() => onControl(true)} disabled={busy}><Hand size={12} aria-hidden /> Take input control</button> : null}
      {canType(item, me) ? <button className="btn sm" onClick={() => onControl(false)} disabled={busy}>Give input back</button> : null}
      {item.mine === 'input' && item.holder && item.holder !== me ? <span className="faint">Someone else holds input. You can watch.</span> : null}
    </div> : null}
    {owner && !item.stopped ? <>
      <div className="tl-row p3-owner-actions">
        <button className="btn sm" onClick={onReclaim} disabled={busy || !item.holder} title={item.holder ? 'Take input back now. Remote typing on your PC stops straight away.' : 'Nobody else holds input'}><Undo2 size={12} aria-hidden /> Reclaim input</button>
        <button className="btn sm ghost" onClick={onStop} disabled={busy}><Square size={11} aria-hidden /> Stop sharing</button>
      </div>
      <TerminalGrants item={item} people={people} me={me} busy={busy} onGrant={onGrant} />
    </> : null}
  </li>;
}

/** The owner sets each member's access: none, watch, or watch and type. */
export function TerminalGrants({ item, people, me, busy, onGrant }: { item: TerminalItem; people: People; me: string | null; busy?: boolean; onGrant: (personId: string, access: TerminalAccess) => void }) {
  const rows = grantRows(item.owner, item.grants, people, 'terminal');
  const id = useId();
  if (!rows.length) return <p className="faint">No other member yet to give access to.</p>;
  return <div className="p3-grants" role="group" aria-label={`Who may watch or type into ${item.label}`}>
    <h4>Access</h4>
    <ul>{rows.map((r) => <li key={r.personId}>
      <Who personId={r.personId} people={people} me={me} />
      <span className="grow" />
      <label className="sr-only" htmlFor={`${id}-${r.personId}`}>Access for this person</label>
      <select id={`${id}-${r.personId}`} className="select sm" value={r.access === 'interact' ? 'read' : r.access} disabled={busy} onChange={(e) => onGrant(r.personId, e.target.value as TerminalAccess)}>
        {(['none', 'read', 'input'] as const).map((a) => <option key={a} value={a}>{ACCESS_WORDS[a].label}</option>)}
      </select>
    </li>)}</ul>
    <p className="faint">Watch shows the output only. Watch and type lets them type once they take input control; you can take it back any time. A project role alone never shows anyone this terminal.</p>
  </div>;
}

/** Offering one of this PC's Terminal sessions: which one, and the name the others will see. */
export function OfferTerminalForm({ sessions, terminalId, label, onPick, onLabel }: { sessions: readonly TerminalRecord[] | undefined; terminalId: string; label: string; onPick: (id: string) => void; onLabel: (v: string) => void }) {
  const id = useId();
  const problem = label ? labelProblem(label) : null;
  if (sessions && !sessions.length) return <p className="faint">No terminal is running on this PC. Start one in a Terminal panel, then offer it here.</p>;
  return <div className="shp-form p3-offer-form">
    <div className="field"><label className="label" htmlFor={`${id}-s`}>Terminal session on this PC</label>
      <select id={`${id}-s`} className="select" value={terminalId} onChange={(e) => onPick(e.target.value)} disabled={!sessions}>
        <option value="">{sessions ? 'Choose a session…' : 'Looking for terminals on this PC…'}</option>
        {(sessions ?? []).map((s) => <option key={s.id} value={s.id}>{s.title || s.cwdRel || s.id} · {s.cwdRel || 'project folder'}</option>)}
      </select>
    </div>
    <div className="field"><label className="label" htmlFor={`${id}-l`}>Name the others will see</label><input id={`${id}-l`} className="input" value={label} onChange={(e) => onLabel(e.target.value)} maxLength={120} />{problem ? <p className="shp-error">{problem}</p> : null}</div>
    <p className="faint">Nobody sees it until you give them access below. It keeps running in its Terminal panel. Stopping the share does not end it.</p>
  </div>;
}

export interface PreviewCardProps {
  item: PreviewItem;
  people: People;
  me: string | null;
  thisDevice: string | null;
  open: boolean;
  busy?: boolean;
  onOpen: () => void;
  onClose: () => void;
  onGrant: (personId: string, interact: boolean) => void;
  onStop: () => void;
}

/** One offered preview: its label, owner, device, the port (its owner's only), and the person's part in it. */
export function PreviewCard({ item, people, me, thisDevice, open, busy, onOpen, onClose, onGrant, onStop }: PreviewCardProps) {
  const down = shareDown(item);
  const owner = isOwner(item);
  const link = linkWords(item.tunnel);
  return <li className={`p3-share${open ? ' selected' : ''}`} aria-current={open || undefined}>
    <div className="p3-row-head">
      <MonitorPlay size={14} aria-hidden />
      <b className="p3-label">{item.label}</b>
      {down ? <StateTag tone="warn" label="Not available" /> : owner ? <StateTag tone="ok" label="Shared" /> : <StateTag tone={item.tunnel ? link.tone : 'idle'} label={item.tunnel ? link.label : 'Interactive'} />}
      <span className="grow" />
      {!owner && !down ? open ? <button className="btn sm" onClick={onClose}>Close preview</button> : <button className="btn sm" onClick={onOpen} disabled={busy}>Open preview</button> : null}
    </div>
    <dl className="p3-facts">
      <dt>Offered by</dt><dd><Who personId={item.owner} people={people} me={me} /></dd>
      <dt>Runs on</dt><dd><Device deviceId={item.deviceId} here={item.offeredHere || item.deviceId === thisDevice} /></dd>
      {owner && item.port !== null ? <><dt>Port</dt><dd><code>127.0.0.1:{item.port}</code> <span className="faint">(only you see this)</span></dd></> : null}
      {!owner ? <><dt>You</dt><dd>May use it: what you do acts on their app</dd></> : null}
    </dl>
    {down ? <p className="p3-note">{down}</p> : null}
    {item.tunnel?.status === 'disconnected' && link.detail ? <p className="p3-note">{link.detail}</p> : null}
    {owner && !item.stopped ? <>
      <div className="tl-row p3-owner-actions"><button className="btn sm ghost" onClick={onStop} disabled={busy}><Square size={11} aria-hidden /> Stop sharing</button></div>
      <PreviewGrants item={item} people={people} me={me} busy={busy} onGrant={onGrant} />
    </> : null}
  </li>;
}

/** The owner sets who may use a preview. Using it is interacting: there is no read-only preview. */
export function PreviewGrants({ item, people, me, busy, onGrant }: { item: PreviewItem; people: People; me: string | null; busy?: boolean; onGrant: (personId: string, interact: boolean) => void }) {
  const rows = grantRows(item.owner, item.grants, people, 'preview');
  if (!rows.length) return <p className="faint">No other member yet to give access to.</p>;
  return <div className="p3-grants" role="group" aria-label={`Who may use ${item.label}`}>
    <h4>Who may use it</h4>
    <ul>{rows.map((r) => <li key={r.personId}>
      <label className="shp-choice"><input type="checkbox" checked={r.access === 'interact'} disabled={busy} onChange={(e) => onGrant(r.personId, e.target.checked)} /><span><Who personId={r.personId} people={people} me={me} /></span></label>
    </li>)}</ul>
    <p className="faint">{PREVIEW_GRANT_ABOUT}</p>
  </div>;
}

/** Offering a running local service by its port, with the name the others will see. */
export function OfferPreviewForm({ port, label, onPort, onLabel }: { port: string; label: string; onPort: (v: string) => void; onLabel: (v: string) => void }) {
  const id = useId();
  const pp = port ? portProblem(port) : null, lp = label ? labelProblem(label) : null;
  return <div className="shp-form p3-offer-form">
    <div className="p3-grid2">
      <div className="field"><label className="label" htmlFor={`${id}-p`}>Port on this PC</label><input id={`${id}-p`} className="input" inputMode="numeric" value={port} onChange={(e) => onPort(e.target.value)} placeholder="5173" />{pp ? <p className="shp-error">{pp}</p> : null}</div>
      <div className="field"><label className="label" htmlFor={`${id}-l`}>Name the others will see</label><input id={`${id}-l`} className="input" value={label} onChange={(e) => onLabel(e.target.value)} maxLength={120} />{lp ? <p className="shp-error">{lp}</p> : null}</div>
    </div>
    <p className="faint">Only that one port on this PC is reached, through your PC. Nobody gets a general way into your network, and Lattice Aspect’s ports are refused. People you allow can click, type and submit in the app, and its sign-in still applies.</p>
  </div>;
}

export { ACCESS_WORDS };
