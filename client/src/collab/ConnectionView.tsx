import { useEffect, useId, useState } from 'react';
import { CircleAlert } from 'lucide-react';
import { COLLAB_ADDRESSES_MAX, COLLAB_RELAYS_MAX, type CollabConnectionSettings, type CollabConnectionView } from '@shared/collab/api';
import { useShared } from '../queries/shared';
import { collabApi } from './api';
import { connectionQuery } from './data';
import { refusalOf, saveBlob, type Refusal } from './flows';
import { addressWords, engineWords, nextStep } from './words';
import { ReachNote } from './Dialogs';

/**
 * How this PC may be reached for Shared projects (package 3A; the routes are 2E's). Saving settings opens nothing: the
 * service tells the engine to listen only while a project needs it (an invitation is open, a member connects, or a join
 * dials). The relay service's grant is a secret: the page sends it once and only ever shows "set" or "not set"; the field
 * is cleared as soon as it is sent.
 */

function Problem({ r }: { r: Refusal | null }) {
  if (!r) return null;
  const next = nextStep(r.code);
  return <p className="sy-bad shp-problem" role="alert"><CircleAlert size={13} aria-hidden /> {r.message}{next ? ` ${next}` : ''}</p>;
}

export interface SettingsDraft { lanEnabled: boolean; addresses: string[]; port: string; nearby: boolean; relayOnly: boolean; relays: string; rendezvous: string; routerMapping: boolean }
export const draftOf = (s: CollabConnectionSettings): SettingsDraft => ({ lanEnabled: s.lan.enabled, addresses: [...s.lan.addresses], port: String(s.lan.port), nearby: s.nearby, relayOnly: s.relayOnly, relays: s.relays.join('\n'), rendezvous: s.rendezvous ?? '', routerMapping: s.routerMapping !== false });

/** The draft as the route takes it, or what is still wrong with it (checked again by the service). */
export function settingsInput(d: SettingsDraft): { ok: true; input: Parameters<typeof collabApi.saveConnection>[0] } | { ok: false; problem: string } {
  const port = Number(d.port);
  if (!/^\d{1,5}$/.test(d.port.trim()) || port > 65_535) return { ok: false, problem: 'The port is a number from 0 to 65535 (0 lets Windows choose).' };
  if (d.lanEnabled && !d.addresses.length) return { ok: false, problem: 'Choose at least one address to listen on, or turn the local network off.' };
  if (d.addresses.length > COLLAB_ADDRESSES_MAX) return { ok: false, problem: `At most ${COLLAB_ADDRESSES_MAX} addresses.` };
  if (d.nearby && !d.lanEnabled) return { ok: false, problem: 'Nearby discovery needs the local network on.' };
  const relays = d.relays.split(/\s+/).map((r) => r.trim()).filter(Boolean);
  if (relays.length > COLLAB_RELAYS_MAX) return { ok: false, problem: `At most ${COLLAB_RELAYS_MAX} relays.` };
  if (d.relayOnly && !relays.length) return { ok: false, problem: 'Relay only needs at least one relay address.' };
  const rendezvous = d.rendezvous.trim() || null;
  return { ok: true, input: { lan: { enabled: d.lanEnabled, addresses: d.lanEnabled ? d.addresses : [], port }, nearby: d.nearby, relayOnly: d.relayOnly, relays, rendezvous, routerMapping: d.routerMapping } };
}

export function SettingsForm({ view, draft, problem, saved, busy, onDraft, onSave }: { view: CollabConnectionView; draft: SettingsDraft; problem: Refusal | null; saved: boolean; busy: boolean; onDraft: (d: SettingsDraft) => void; onSave: () => void }) {
  const id = useId();
  const checked = settingsInput(draft);
  const toggle = (address: string, on: boolean) => onDraft({ ...draft, addresses: on ? [...draft.addresses, address] : draft.addresses.filter((a) => a !== address) });
  return <form className="shp-form" onSubmit={(e) => { e.preventDefault(); if (checked.ok && !busy) onSave(); }} aria-label="Connection settings">
    <p>{view.reach.automatic ? 'Lattice Aspect chooses how this PC is reached: on this network, and from other networks through your router. There’s nothing to set up.' : 'Advanced settings are saved, so this PC is reached only the way they say.'}</p>
    <details className="shp-details" open={!view.reach.automatic || !draft.routerMapping}>
    <summary>Advanced</summary>
    <p className="faint">{view.note}</p>
    <fieldset className="shp-fieldset">
      <legend className="label">Your router</legend>
      <label className="shp-choice"><input type="checkbox" checked={draft.routerMapping} onChange={(e) => onDraft({ ...draft, routerMapping: e.target.checked })} /><span><b>Ask my router to let invited people reach this PC</b><span className="faint tiny"> While a project is shared or you are in one, Lattice Aspect asks your router (PCP, NAT-PMP or UPnP) to forward one port to it, and removes that when sharing stops. Off: only people on this network can join, unless a relay is set below.</span></span></label>
    </fieldset>
    <fieldset className="shp-fieldset">
      <legend className="label">On this network</legend>
      <label className="shp-choice"><input type="checkbox" checked={draft.lanEnabled} onChange={(e) => onDraft({ ...draft, lanEnabled: e.target.checked, ...(e.target.checked ? {} : { nearby: false }) })} /><span><b>Listen on the local network</b><span className="faint tiny"> Windows may ask to allow Lattice Aspect through the firewall the first time. This PC isn’t open to the network until you share a project and invite someone, or join one.</span></span></label>
      {draft.lanEnabled ? <div className="shp-addresses" role="group" aria-label="Addresses to listen on">
        {view.interfaces.map((a) => { const w = addressWords(a); return <label key={a.address} className={`shp-choice${w.selectable ? '' : ' off'}`}><input type="checkbox" disabled={!w.selectable} checked={draft.addresses.includes(a.address)} onChange={(e) => toggle(a.address, e.target.checked)} /><span><code>{w.label}</code>{w.note ? <span className="faint tiny"> {w.note}</span> : null}</span></label>; })}
        {!view.interfaces.length ? <p className="faint tiny">This PC has no network address to offer.</p> : null}
        <div className="field shp-port"><label className="label" htmlFor={`${id}-port`}>Port</label><input id={`${id}-port`} className="input" inputMode="numeric" value={draft.port} onChange={(e) => onDraft({ ...draft, port: e.target.value })} aria-describedby={`${id}-port-note`} /><p id={`${id}-port-note`} className="faint tiny">0 lets Windows choose a free port each time.</p></div>
      </div> : null}
      <label className={`shp-choice${draft.lanEnabled ? '' : ' off'}`}><input type="checkbox" disabled={!draft.lanEnabled} checked={draft.nearby} onChange={(e) => onDraft({ ...draft, nearby: e.target.checked })} /><span><b>Nearby discovery</b><span className="faint tiny"> Lets devices on this network find this PC while it listens. It announces only that a service is here, never a project’s name.</span></span></label>
    </fieldset>
    <fieldset className="shp-fieldset">
      <legend className="label">Through a relay</legend>
      <label className="shp-choice"><input type="checkbox" checked={draft.relayOnly} onChange={(e) => onDraft({ ...draft, relayOnly: e.target.checked })} /><span><b>Relay only</b><span className="faint tiny"> Never listen on the network: every connection goes through a relay.</span></span></label>
      <div className="field"><label className="label" htmlFor={`${id}-relays`}>Relay addresses (one per line)</label><textarea id={`${id}-relays`} className="textarea" rows={3} value={draft.relays} onChange={(e) => onDraft({ ...draft, relays: e.target.value })} spellCheck={false} placeholder="/dns4/relay.example.com/tcp/443/wss/p2p/…" /></div>
      <div className="field"><label className="label" htmlFor={`${id}-rdv`}>Relay service address</label><input id={`${id}-rdv`} className="input" value={draft.rendezvous} onChange={(e) => onDraft({ ...draft, rendezvous: e.target.value })} spellCheck={false} placeholder="https://relay.example.com" /></div>
    </fieldset>
    <p className="faint tiny">Choosing addresses, a relay or relay only replaces the automatic way. Clear them all to go back to it.</p>
    {!checked.ok ? <p className="tiny sy-warn" aria-live="polite">{checked.problem}</p> : null}
    <Problem r={problem} />
    <div className="tl-row"><button type="submit" className="btn primary sm" disabled={busy || !checked.ok}>{busy ? 'Saving…' : 'Save'}</button>{saved ? <span className="sy-ok tiny" role="status">Saved. Nothing new is opened to the network until a project needs it.</span> : null}</div>
    </details>
  </form>;
}

export function GrantForm({ grant, note, onSet, onClear, busy, problem }: { grant: CollabConnectionView['grant']; note: string | null; onSet: (value: string) => void; onClear: () => void; busy: boolean; problem: Refusal | null }) {
  const id = useId();
  // the grant is typed here and sent once; the field is emptied straight after, and the page never reads it back
  const [value, setValue] = useState('');
  return <form className="shp-form" onSubmit={(e) => { e.preventDefault(); if (value.trim() && !busy) { const v = value.trim(); setValue(''); onSet(v); } }} aria-label="Relay service grant">
    <p>Grant: <b>{grant === 'set' ? 'set' : grant === 'not set' ? 'not set' : grant === 'checking' ? 'being checked' : 'cannot be read on this PC'}</b>{note ? <span className="faint"> · {note}</span> : null}</p>
    <div className="field"><label className="label" htmlFor={`${id}-grant`}>{grant === 'set' ? 'Replace the grant' : 'Set the grant'}</label><input id={`${id}-grant`} className="input" type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} spellCheck={false} /></div>
    <p className="faint tiny">The relay service gives you this grant. It is kept protected on this PC and never shown again.</p>
    <Problem r={problem} />
    <div className="tl-row"><button type="submit" className="btn sm" disabled={busy || !value.trim()}>Save the grant</button>{grant === 'set' ? <button type="button" className="btn sm ghost" disabled={busy} onClick={onClear}>Clear it</button> : null}</div>
  </form>;
}

/** The diagnostics answer in plain words first; the whole answer only when asked for. */
export function diagnosticsWords(d: Record<string, unknown>): string[] {
  const out: string[] = [];
  const engine = d.engine as { state?: string; reason?: string | null } | undefined;
  // here the person is already in Diagnostics, so the engine is said without pointing back to this screen
  if (engine?.state) out.push(engine.state === 'off' ? `Shared projects is not running${engine.reason ? ` (${engine.reason})` : ''}: it starts with Lattice Aspect while it’s turned on in Modules. If this stays, restart Lattice Aspect.` : engineWords(engine.state, engine.reason ?? null) ?? 'Shared projects is running.');
  if (typeof d.identity === 'string') out.push(d.identity === 'ready' ? 'Your identity is ready.' : `Your identity: ${d.identity}.`);
  const net = d.network as { mode?: string; reason?: string; listen?: unknown[]; peers?: unknown[] } | null | undefined;
  if (net) {
    out.push(net.mode === 'quiet' || net.mode === 'off' ? 'Nothing is listening on the network now.' : `Network: ${net.mode ?? 'unknown'}${net.reason ? ` (${net.reason})` : ''}.`);
    if (Array.isArray(net.listen)) out.push(net.listen.length ? `Listening at ${net.listen.length} address${net.listen.length === 1 ? '' : 'es'}.` : 'Not listening at any address.');
    if (Array.isArray(net.peers)) out.push(`${net.peers.length} other device${net.peers.length === 1 ? '' : 's'} known on the network.`);
  } else if (typeof d.networkError === 'string') out.push(`The network state could not be read (${d.networkError}).`);
  else out.push('The network state is read once Shared projects is running.');
  const c = d.connection as { relays?: number; rendezvous?: boolean; grant?: string; listeningWanted?: unknown } | undefined;
  if (c) out.push(`${c.relays ?? 0} relay${c.relays === 1 ? '' : 's'} saved. Relay service ${c.rendezvous ? 'set' : 'not set'}. Grant ${c.grant ?? 'unknown'}.`);
  const last = d.lastError as { message?: string } | null | undefined;
  if (last?.message) out.push(`Last problem: ${last.message}`);
  return out;
}

function Diagnostics() {
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const [savedAs, setSavedAs] = useState<string | null>(null);
  const run = async () => { setBusy(true); setProblem(null); try { setData(await collabApi.diagnostics()); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); } };
  // the sanitized file (codes, counts, versions, times): what to send whoever helps, with nothing private in it
  const save = async () => { setBusy(true); setProblem(null); setSavedAs(null); try { const out = await collabApi.diagnosticsExport(); saveBlob(document, out.blob, out.fileName); setSavedAs(out.fileName); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); } };
  return <section className="shp-sec" aria-label="Diagnostics">
    <h4>Diagnostics</h4>
    <p className="faint tiny">What the network connection reports now. It holds no key, grant or invitation. The saved file holds only codes, counts, versions and times, and no names, addresses, paths or content.</p>
    <div className="tl-row"><button className="btn sm" disabled={busy} onClick={() => void run()}>{busy ? 'Reading…' : data ? 'Read again' : 'Read diagnostics'}</button><button className="btn sm ghost" disabled={busy} onClick={() => void save()}>Save diagnostics</button>{savedAs ? <span className="sy-ok tiny" role="status">Saved as {savedAs}.</span> : null}</div>
    <Problem r={problem} />
    {data ? <>
      <ul className="shp-pending" role="status">{diagnosticsWords(data).map((t) => <li key={t}>{t}</li>)}</ul>
      <details className="shp-details"><summary className="small">Details</summary><pre className="tiny">{JSON.stringify(data, null, 2)}</pre></details>
    </> : null}
  </section>;
}

export function ConnectionView({ visible }: { visible: boolean }) {
  const { data: view, error } = useShared(connectionQuery, visible);
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [grantProblem, setGrantProblem] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  // the form starts from what is saved, and keeps the person's edits while the view reads again
  useEffect(() => { if (view && !draft) setDraft(draftOf(view.settings)); }, [view, draft]);
  // Diagnostics stays reachable when the settings cannot be read: that is when it is needed most
  if (!view) return <div className="shp-connection">
    {error ? <div className="shp-sec" role="alert"><p className="sy-bad"><CircleAlert size={13} aria-hidden /> The connection settings could not be read: {error}</p><div className="tl-row"><button className="btn sm" onClick={() => connectionQuery.refresh()}>Read again</button></div></div> : <p className="shp-quiet" role="status">Reading the connection settings…</p>}
    <Diagnostics />
  </div>;
  const stuck = view.network && !view.network.listening && view.network.reason === 'listen-failed';
  const save = async () => {
    if (!draft) return;
    const c = settingsInput(draft);
    if (!c.ok) return;
    setBusy(true); setProblem(null); setSaved(false);
    try { const v = await collabApi.saveConnection(c.input); connectionQuery.set(v); setDraft(draftOf(v.settings)); setSaved(true); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  const grant = async (value: string | null) => {
    setBusy(true); setGrantProblem(null);
    try { await collabApi.setGrant(value); connectionQuery.refresh(); } catch (e) { setGrantProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  return <div className="shp-connection">
    <section className="shp-sec" aria-label="How this PC may be reached">
      <h4>How this PC may be reached</h4>
      {error ? <p className="shp-stale" role="status">Showing what was read last: {error}</p> : null}
      <p className="faint tiny">Now: {view.network ? (view.network.listening ? `listening at ${view.network.listening} address${view.network.listening === 1 ? '' : 'es'}` : 'not listening') : 'not listening'}{view.network?.nearby ? ', nearby discovery on' : ''}.</p>
      {stuck ? <p className="sy-warn tiny" role="status">This PC could not listen on its addresses. Read diagnostics below to see which ones and why.</p> : null}
      <ReachNote reach={view.reach} />
      {draft ? <SettingsForm view={view} draft={draft} problem={problem} saved={saved} busy={busy} onDraft={(d) => { setDraft(d); setSaved(false); }} onSave={() => void save()} /> : null}
    </section>
    <section className="shp-sec" aria-label="Relay service grant">
      <details className="shp-details" open={view.grant !== 'not set'}>
        <summary>Advanced: relay service grant</summary>
        <GrantForm grant={view.grant} note={view.grantNote} busy={busy} problem={grantProblem} onSet={(v) => void grant(v)} onClear={() => void grant(null)} />
      </details>
    </section>
    <Diagnostics />
  </div>;
}
