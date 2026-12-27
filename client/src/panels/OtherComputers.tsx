import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Cpu, MemoryStick, MonitorCog } from 'lucide-react';
import { wsApi } from '../workspaces/api';
import { useApp } from '../store';
import { localServersChanged } from '../agents/LocalServer';
import { machineDisclosure, type FoundServer, type GpuReading, type MachineReading, type MachineServerView, type MachineView, type MachinesReport, type ServerKind, type RunningServer, type StartQuestion, type StartAnswers } from '@shared/machines';

/**
 * Other computers (2026-12-22, docs/LOCAL-MODELS.md §34; the owner: "I need to be able to connect Lattice to my new
 * Workstation … But I want to be able to keep controlling Lattice from my main desktop"). One card a computer: whether it
 * is connected and why not, its graphics cards, processor and memory as it reports them, and the model servers the person
 * chose there with Start, Stop and Switch. Every change is the person's own press. Putting the helper there, stopping a
 * server and starting one beside another program on the card are asked first. A reading the computer does not give is left
 * out, never shown as zero.
 */
const KIND: Record<ServerKind, string> = { strata: 'Strata', 'llama.cpp': 'llama.cpp', vllm: 'vLLM', ollama: 'Ollama', sglang: 'SGLang', comfyui: 'ComfyUI' };
const bytes = (n: number) => (n >= 1e12 ? `${(n / 1e12).toFixed(1)} TB` : n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e11 ? 0 : 1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`);
const gb = (mib: number) => `${(mib / 1024).toFixed(mib >= 102_400 ? 0 : 1)} GB`;

type Signal = 'ok' | 'info' | 'warn' | 'danger' | 'none';
/** A computer's state in words, with its mark. */
export function phaseWords(v: Pick<MachineView, 'phase' | 'helperOutdated'>): { says: string; signal: Signal } {
  switch (v.phase) {
    case 'connected': return { says: 'Connected', signal: 'ok' };
    case 'connecting': return { says: 'Connecting…', signal: 'info' };
    case 'no-helper': return { says: v.helperOutdated ? 'Helper needs an update' : 'Needs the helper', signal: 'warn' };
    case 'lost': return { says: 'Connection lost, trying again', signal: 'warn' };
    case 'failed': return { says: 'Can’t connect', signal: 'danger' };
    default: return { says: 'Turned off', signal: 'none' };
  }
}
/** A model server's state in words, with its mark. */
export function serverWords(s: Pick<MachineServerView, 'state' | 'reach'>): { says: string; signal: Signal } {
  if (s.state === 'running') return s.reach === 'yes' ? { says: 'Running', signal: 'ok' } : s.reach === 'blocked' ? { says: 'Running, not reachable', signal: 'warn' } : { says: 'Running, not answering', signal: 'warn' };
  switch (s.state) {
    case 'starting': return { says: 'Starting…', signal: 'info' };
    case 'stopping': return { says: 'Stopping…', signal: 'info' };
    case 'stopped': return { says: 'Stopped', signal: 'none' };
    case 'failed': return { says: 'Failed', signal: 'danger' };
    case 'missing': return { says: 'No longer there', signal: 'warn' };
    default: return { says: 'Not known', signal: 'none' };
  }
}

/**
 * A start with every question it raises. Each is asked about what is true now, and the answer covers only that: whatever
 * changed meanwhile comes back from the service as a new question, with nothing done yet.
 */
export interface StartAt { where: string; label: string; /** What runs there now, as far as the page knows; left out when it does not know. */ others?: RunningServer[] }
export const startAt = (m: MachineView, s: MachineServerView): StartAt => ({
  where: m.machine.label, label: s.label,
  others: [...m.servers, ...(m.engine?.server ? [m.engine.server] : [])].filter((x) => x.id !== s.id && ['running', 'starting', 'stopping'].includes(x.state)).map((x) => ({ id: x.id, label: x.label, run: x.run ?? '' })),
});
export async function startAsking({ where, label, others }: StartAt, yes: (q: { title: string; message: string; confirmLabel: string }) => Promise<boolean>, send: (how: StartAnswers) => Promise<unknown>, during: (go: () => Promise<void>) => Promise<unknown> = (go) => go()): Promise<void> {
  const how: StartAnswers = {};
  let known = !!others;
  const switching = async (list: RunningServer[], again = false): Promise<boolean> => {
    if (!(await yes({ title: `Switch to ${label}?`, message: `${again ? `What runs on ${where} has changed. Nothing was stopped. ` : ''}Stops ${list.map((x) => x.label).join(' and ')} on ${where}, then starts ${label}. Anything using ${list.length > 1 ? 'them' : 'it'} now is cut off, whether or not Lattice Aspect started it.`, confirmLabel: 'Switch' }))) return false;
    known = true;
    how.switch = list.map(({ id, run }) => ({ id, run })); return true;
  };
  if (others?.length && !(await switching(others))) return;
  await during(async () => {
    for (let round = 0; ; round++) {
      try { await send(how); return; }
      catch (e) {
        const err = e as { code?: string; message: string; payload?: { current?: StartQuestion } }, q = err.code === 'CONFIRM_REQUIRED' ? err.payload?.current : undefined;
        if (!q || round >= 5) throw e;
        if (q.running) { if (!q.running.length) how.switch = undefined; else if (!(await switching(q.running, known))) return; }
        else if (q.doubts) { if (!(await yes({ title: q.doubts.includes('unread') ? `The graphics card on ${where} can’t be read` : `The graphics card on ${where} is in use`, message: err.message, confirmLabel: 'Start anyway' }))) return; how.anyway = q.doubts; }
        else if (q.recover) { if (!(await yes({ title: `${label} keeps failing`, message: `${err.message} Starting it again clears that count. If it still fails, ${where} stops trying again after a few times.`, confirmLabel: 'Start again' }))) return; how.recover = true; }
        else throw e;
      }
    }
  });
}

export function OtherComputersSection({ visible }: { visible: boolean }) {
  const [report, setReport] = useState<MachinesReport>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [refusal, setRefusal] = useState<{ at: string; text: string }>();
  const [found, setFound] = useState<Record<string, FoundServer[] | undefined>>({});
  const [logs, setLogs] = useState<Record<string, string[] | undefined>>({});
  const live = useRef(true), asked = useRef(new Set<string>()), reading = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const load = useCallback(async () => {
    if (reading.current) return; // one look at a time: a slow computer never piles them up
    reading.current = true;
    try { const r = await wsApi.machines(); if (live.current) { setReport(r); setError(undefined); } }
    catch (e) { if (live.current) setError((e as Error).message); }
    finally { reading.current = false; }
  }, []);
  const moving = !!report?.machines.some((m) => m.phase === 'connecting' || m.engine?.job?.state === 'working' || [...m.servers, m.engine?.server].some((s) => s?.state === 'starting' || s?.state === 'stopping'));
  useEffect(() => {
    if (!visible) return;
    void load();
    const t = setInterval(() => void load(), moving ? 1500 : 5000);
    return () => clearInterval(t);
  }, [visible, moving, load]);

  /** One change at a time; its refusal is said on the computer it was for. */
  const act = async (at: string, what: string, fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(`${at}:${what}`); setRefusal(undefined);
    try { await fn(); return true; }
    catch (e) { if (live.current) setRefusal({ at, text: (e as Error).message }); return false; }
    finally { if (live.current) setBusy(undefined); await load(); localServersChanged(); }
  };
  const look = useCallback(async (id: string) => {
    try { const r = await wsApi.machineFound(id); if (live.current) setFound((f) => ({ ...f, [id]: r.found })); }
    catch (e) { if (live.current) setRefusal({ at: id, text: (e as Error).message }); }
  }, []);
  // a computer connected with nothing chosen yet shows what it has, once, without being asked
  useEffect(() => {
    for (const m of report?.machines ?? []) if (m.phase === 'connected' && !m.machine.servers.length && !asked.current.has(m.machine.id)) { asked.current.add(m.machine.id); void look(m.machine.id); }
  }, [report, look]);

  const ask = useApp((s) => s.ask);
  const start = (m: MachineView, s: MachineServerView, doc?: Document) => startAsking(startAt(m, s), async (q) => (await ask({ ...q, doc })).ok, (how) => wsApi.machineServer(m.machine.id, s.id, 'start', how), (go) => act(m.machine.id, `${s.id}:start`, go));
  const stop = async (m: MachineView, s: MachineServerView, doc?: Document) => {
    if ((await ask({ title: `Stop ${s.label}?`, message: s.kind === 'comfyui' ? `Stops ${s.label} on ${m.machine.label}. A picture or video it is making now is lost. Create starts it again.` : `Stops ${s.label} on ${m.machine.label}. Anything using it now is cut off, and an agent on it can’t reply until it is started again.`, confirmLabel: 'Stop', doc })).ok) await act(m.machine.id, `${s.id}:stop`, () => wsApi.machineServer(m.machine.id, s.id, 'stop'));
  };
  const engine = async (m: MachineView, what: 'setup' | 'cancel' | 'remove', doc?: Document) => {
    const has = m.engine?.models.length ?? 0;
    if (what === 'remove' && !(await ask({ title: `Remove pictures and video from ${m.machine.label}?`, message: `Deletes ComfyUI${has ? ` and the ${has === 1 ? 'model file' : `${has} model files`} downloaded for it (${bytes(m.engine!.models.reduce((n, f) => n + f.bytes, 0))})` : ''} from ${m.machine.label}. What it made and Lattice Aspect brought here stays here.`, confirmLabel: 'Remove', doc })).ok) return;
    await act(m.machine.id, `engine:${what}`, () => wsApi.machineEngine(m.machine.id, what));
  };
  const remove = async (m: MachineView, doc?: Document) => {
    if (!(await ask({ title: `Remove ${m.machine.label}?`, message: `Takes ${m.machine.label} out of this list and removes Lattice Aspect’s helper from it. Its model servers and files stay as they are.`, confirmLabel: 'Remove', doc })).ok) return;
    await act(m.machine.id, 'remove', async () => {
      const r = await wsApi.removeMachine(m.machine.id);
      asked.current.delete(m.machine.id);
      if (r.helperLeft) useApp.getState().toast(`${m.machine.label} couldn’t be reached, so the helper is still there, in ~/.local/share/lattice-aspect. It does nothing unless Lattice Aspect connects.`, 'warn');
    });
  };
  return (
    <OtherComputersView
      report={report} error={error} busy={busy} refusal={refusal} found={found} logs={logs}
      onAdd={(ssh, label) => act('add', 'add', () => wsApi.addMachine(ssh, label))}
      onConnect={(m, on) => void act(m.machine.id, 'connect', () => wsApi.connectMachine(m.machine.id, on))}
      onHelper={(m) => void act(m.machine.id, 'helper', () => wsApi.installMachineHelper(m.machine.id))}
      onRemove={(m, doc) => void remove(m, doc)}
      onFind={(m, open) => (open ? void look(m.machine.id) : setFound((f) => ({ ...f, [m.machine.id]: undefined })))}
      onChoose={(m, units, labels) => void act(m.machine.id, 'choose', () => wsApi.chooseMachineServers(m.machine.id, units, labels)).then((ok) => { if (ok) setFound((f) => ({ ...f, [m.machine.id]: undefined })); })}
      onStart={(m, s, doc) => void start(m, s, doc)}
      onStop={(m, s, doc) => void stop(m, s, doc)}
      onEngine={(m, what, doc) => void engine(m, what, doc)}
      onStudio={() => void import('../workspaces/dock').then(({ dock }) => dock.open('local-media', { mediaMode: 'studio' }))}
      onLog={(m, s) => { const k = `${m.machine.id}/${s.id}`; if (logs[k]) setLogs((l) => ({ ...l, [k]: undefined })); else void wsApi.machineLog(m.machine.id, s.id).then((r) => setLogs((l) => ({ ...l, [k]: r.lines }))).catch((e) => setRefusal({ at: m.machine.id, text: (e as Error).message })); }}
      // a layout action: New agent opens on this server; it starts and sends nothing
      onAgent={(s) => void import('../workspaces/dock').then(({ dock }) => dock.open('new-managed', { provider: 'local', localRuntime: 'strata', localEndpoint: s.endpointId }, { another: true }))}
    />
  );
}

export interface OtherComputersViewProps {
  report?: MachinesReport; error?: string; busy?: string; refusal?: { at: string; text: string };
  found?: Record<string, FoundServer[] | undefined>; logs?: Record<string, string[] | undefined>;
  onAdd?: (ssh: string, label?: string) => Promise<boolean>; onConnect?: (m: MachineView, on: boolean) => void; onHelper?: (m: MachineView) => void; onRemove?: (m: MachineView, doc?: Document) => void;
  onFind?: (m: MachineView, open: boolean) => void; onChoose?: (m: MachineView, units: string[], labels: Record<string, string>) => void;
  onStart?: (m: MachineView, s: MachineServerView, doc?: Document) => void; onStop?: (m: MachineView, s: MachineServerView, doc?: Document) => void; onLog?: (m: MachineView, s: MachineServerView) => void; onAgent?: (s: MachineServerView) => void;
  onEngine?: (m: MachineView, what: 'setup' | 'cancel' | 'remove', doc?: Document) => void; onStudio?: () => void;
}

/** The tab as drawn (tests render it directly). */
export function OtherComputersView(p: OtherComputersViewProps) {
  if (!p.report) return p.error ? <p className="sy-bad" role="alert">{`Your other computers could not be read: ${p.error}`}</p> : <p className="faint" role="status">Reading your other computers…</p>;
  const list = p.report.machines;
  return (
    <section className="ocp" aria-label="Other computers">
      <p className="ocp-lead">{list.length ? 'These computers can run your agents’ models and make pictures and video. Lattice Aspect stays on this PC.' : 'Run models, and make pictures and video, on another computer you own and keep working here. Lattice Aspect stays on this PC and connects over SSH, with the key you already sign in with.'}</p>
      {p.error ? <p className="sy-warn tiny" role="status">{`This may be out of date: ${p.error}`}</p> : null}
      {list.map((m) => <MachineCard key={m.machine.id} m={m} {...p} />)}
      <AddComputer {...p} known={p.report.known.filter((k) => !list.some((m) => m.machine.ssh === k))} first={!list.length} />
    </section>
  );
}

function AddComputer({ known, first, busy, refusal, onAdd }: { known: string[]; first: boolean } & OtherComputersViewProps) {
  const [open, setOpen] = useState(false), [ssh, setSsh] = useState(''), [label, setLabel] = useState(''), ids = useId();
  if (!first && !open) return <button type="button" className="btn sm" onClick={() => setOpen(true)}>Add a computer</button>;
  const adding = busy === 'add:add';
  return (
    <form className="ocp-add" aria-label="Add a computer" onSubmit={(e) => { e.preventDefault(); if (!ssh.trim() || busy) return; void onAdd?.(ssh.trim(), label.trim() || undefined).then((ok) => { if (ok) { setSsh(''); setLabel(''); setOpen(false); } }); }}>
      <div className="ocp-fields">
        <label className="field"><span className="label">Computer</span>
          <input className="input" list={`${ids}-known`} value={ssh} maxLength={320} autoComplete="off" spellCheck={false} placeholder="A name from your SSH settings, or name@address" onChange={(e) => setSsh(e.target.value)} />
          <datalist id={`${ids}-known`}>{known.map((k) => <option key={k} value={k} />)}</datalist>
        </label>
        <label className="field"><span className="label">What to call it</span><input className="input" value={label} maxLength={40} autoComplete="off" placeholder="Workstation" onChange={(e) => setLabel(e.target.value)} /></label>
        <button type="submit" className="btn sm primary" disabled={!ssh.trim() || !!busy}>{adding ? 'Connecting…' : 'Connect'}</button>
        {first ? null : <button type="button" className="ide-link" onClick={() => setOpen(false)}>Cancel</button>}
      </div>
      {known.length ? <p className="faint tiny ocp-known">In your SSH settings: {known.slice(0, 8).map((k, i) => <span key={k}>{i ? ', ' : ''}<button type="button" className="ide-link" onClick={() => setSsh(k)}>{k}</button></span>)}</p> : null}
      {refusal?.at === 'add' ? <p className="sy-bad tiny" role="alert">{refusal.text}</p> : null}
    </form>
  );
}

function MachineCard({ m, ...p }: { m: MachineView } & OtherComputersViewProps) {
  const id = m.machine.id, w = phaseWords(m), doing = (a: string) => p.busy === `${id}:${a}`, on = m.phase === 'connected', off = m.phase === 'off' || m.phase === 'failed', found = p.found?.[id];
  return (
    <article className="ocp-card" aria-label={`${m.machine.label}: ${w.says}`}>
      <header className="ocp-head">
        <span className={`oc-status-mark here-mark-${w.signal}`} aria-hidden />
        <b className="here-name">{m.machine.label}</b>
        <span className="here-state">{w.says}</span>
        <span className="faint tiny ocp-facts">{[m.facts?.os, m.machine.ssh !== m.machine.label ? m.machine.ssh : undefined].filter(Boolean).join(' · ')}</span>
        <span className="ocp-head-acts">
          {off ? <button type="button" className="btn sm primary" disabled={!!p.busy} onClick={() => p.onConnect?.(m, true)}>{doing('connect') ? 'Connecting…' : m.phase === 'failed' ? 'Try again' : 'Connect'}</button> : m.phase === 'no-helper' ? null : <button type="button" className="ide-link" disabled={!!p.busy} onClick={() => p.onConnect?.(m, false)}>Disconnect</button>}
          <button type="button" className="ide-link" disabled={!!p.busy} onClick={(e) => p.onRemove?.(m, e.currentTarget.ownerDocument)}>{doing('remove') ? 'Removing…' : 'Remove'}</button>
        </span>
      </header>
      {m.phase === 'no-helper' ? (
        <div className="ocp-helper">
          <p>{m.helperOutdated ? `The helper on ${m.machine.label} is from another version of Lattice Aspect.` : `This PC can sign in to ${m.machine.label}. To read its graphics card and use it, Lattice Aspect needs a small helper there.`}</p>
          <p className="faint tiny">It is one file in your own folder there, <code>~/.local/share/lattice-aspect</code>. It runs only while Lattice Aspect is connected, accepts no connections of its own, and can only read the computer’s state, start or stop its model servers, and set up pictures and video when you ask. Remove takes it away again.</p>
          <button type="button" className="btn sm primary" disabled={!!p.busy} onClick={() => p.onHelper?.(m)}>{doing('helper') ? 'Setting up…' : m.helperOutdated ? 'Update the helper' : 'Set up the helper'}</button>
        </div>
      ) : m.detail && !on ? <p className="sy-warn tiny ocp-why">{m.detail}</p> : null}
      {on && m.reading ? <Readings label={m.machine.label} r={m.reading} /> : on && m.unread ? <p className="sy-warn tiny" role="status">{`${m.machine.label}’s graphics cards, processor and memory can’t be read right now. Lattice Aspect asks before it starts a model.`}</p> : null}
      {m.servers.length ? (
        <ul className="here-list ocp-servers" aria-label={`Model servers on ${m.machine.label}`}>
          {m.servers.map((s) => <ServerRow key={s.id} m={m} s={s} on={on} {...p} />)}
        </ul>
      ) : null}
      {on ? found ? <Chooser key={found.map((f) => f.unit).join()} m={m} found={found} busy={p.busy} saving={doing('choose')} onChoose={p.onChoose} onClose={m.servers.length ? () => p.onFind?.(m, false) : undefined} />
        : <p className="tiny ocp-more"><button type="button" className="ide-link" disabled={!!p.busy} onClick={() => p.onFind?.(m, true)}>{m.servers.length ? 'Change which model servers are used' : 'Choose model servers'}</button></p> : null}
      {p.refusal?.at === id ? <p className="sy-bad tiny" role="alert">{p.refusal.text}</p> : null}
      {on && m.engine ? <EngineSection m={m} e={m.engine} {...p} /> : null}
      {on && m.servers.length ? <p className="faint tiny ocp-foot">{machineDisclosure(m.machine.label)}</p> : null}
    </article>
  );
}

function ServerRow({ m, s, on, says, more, busy, logs, onStart, onStop, onLog, onAgent }: { m: MachineView; s: MachineServerView; on: boolean; /** In place of its service and port. */ says?: string; more?: ReactNode } & OtherComputersViewProps) {
  const w = on ? serverWords(s) : { says: 'Not connected', signal: 'none' as Signal }, doing = (a: string) => busy === `${m.machine.id}:${s.id}:${a}`;
  const other = [...m.servers, m.engine?.server].some((x) => x && x.id !== s.id && (x.state === 'running' || x.state === 'starting')), lines = logs?.[`${m.machine.id}/${s.id}`];
  const canStart = on && (s.state === 'stopped' || s.state === 'failed'), canStop = on && (s.state === 'running' || s.state === 'starting');
  return (
    <li className={`here-row${w.signal === 'ok' ? ' here-running' : ''}`} aria-label={`${s.label}: ${w.says}`}>
      <span className={`oc-status-mark here-mark here-mark-${w.signal}`} aria-hidden />
      <div className="here-main">
        <p className="here-head"><b className="here-name">{s.label}</b><span className="here-state">{w.says}</span></p>
        <p className="faint tiny">{says ?? `${KIND[s.kind]} · ${s.unit.replace(/\.service$/, '')} · port ${s.port}`}</p>
        {on && s.detail ? <p className="sy-warn tiny">{s.detail}</p> : null}
        {lines ? <pre className="ocp-log" tabIndex={0} aria-label={`${s.label}’s last log lines`}>{lines.join('\n') || 'Its log is empty.'}</pre> : null}
      </div>
      <div className="here-acts">
        {on && s.state === 'running' && s.reach === 'yes' && s.kind !== 'comfyui' ? <button type="button" className="btn sm primary" onClick={() => onAgent?.(s)}>New agent on it</button> : null}
        {canStart ? <button type="button" className="btn sm primary" disabled={!!busy} onClick={(e) => onStart?.(m, s, e.currentTarget.ownerDocument)}>{doing('start') ? 'Starting…' : other ? 'Switch to this' : 'Start'}</button> : null}
        {canStop ? <button type="button" className="btn sm" disabled={!!busy} onClick={(e) => onStop?.(m, s, e.currentTarget.ownerDocument)}>{doing('stop') ? 'Stopping…' : 'Stop'}</button> : null}
        {on && s.state !== 'missing' ? <button type="button" className="ide-link" aria-expanded={!!lines} onClick={() => onLog?.(m, s)}>Log</button> : null}
        {more}
      </div>
    </li>
  );
}

const STEP = { start: 'Getting ready', download: 'Downloading', unpack: 'Unpacking', install: 'Installing', test: 'Trying it on the graphics card', done: 'Done' } as const;
/** Pictures and video there: what it needs, one press to set it up, its progress, then ComfyUI as a server that starts and stops. */
function EngineSection({ m, e, ...p }: { m: MachineView; e: NonNullable<MachineView['engine']> } & OtherComputersViewProps) {
  const where = m.machine.label, doing = (a: string) => p.busy === `${m.machine.id}:engine:${a}`, j = e.job, working = j?.state === 'working', failed = j?.state === 'failed' ? j.detail ?? 'It did not work, and nothing said why.' : undefined;
  const press = (what: 'setup' | 'cancel' | 'remove', label: string, now: string, look = 'ide-link') => <button type="button" className={look} disabled={!!p.busy} onClick={(ev) => p.onEngine?.(m, what, ev.currentTarget.ownerDocument)}>{doing(what) ? now : label}</button>;
  const size = e.models.reduce((n, f) => n + f.bytes, 0), pct = j?.total ? Math.min(100, Math.floor((100 * j.received) / j.total)) : 0;
  const progress = working ? (
    <div className="ocp-job" role="status">
      <p>{`${j.kind === 'setup' ? 'Setting up pictures and video' : 'Model files'}: ${STEP[j.step].toLowerCase()}${j.step === 'download' && j.total ? ` ${bytes(j.received)} of ${bytes(j.total)}` : ''}. It goes on there if you close Lattice Aspect.`}</p>
      {j.step === 'download' && j.total ? <span className="sy-bar" role="progressbar" aria-label={`Downloaded on ${where}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}><i style={{ width: `${pct}%` }} /></span> : null}
      {press('cancel', 'Cancel', 'Stopping…')}
    </div>
  ) : failed ? <p className="sy-warn tiny" role="alert">{failed}</p> : null;
  if (e.state === 'ready' && e.server) return (
    <section className="ocp-engine" aria-label={`Pictures and video on ${where}`}>
      <ul className="here-list ocp-servers">
        <ServerRow m={m} s={e.server} on {...p} says={`ComfyUI${e.version ? ` ${e.version}` : ''} · ${e.models.length ? `${e.models.length} model ${e.models.length === 1 ? 'file' : 'files'}, ${bytes(size)}` : 'no model files yet: Creative Studio downloads them there'}`}
          more={<>
            <button type="button" className="ide-link" onClick={() => p.onStudio?.()}>Creative Studio</button>
            {e.outdated && !working ? press('setup', 'Update', 'Starting…') : null}
            {working ? null : press('remove', 'Remove', 'Removing…')}
          </>} />
      </ul>
      {progress}
    </section>
  );
  return (
    <section className="ocp-engine ocp-helper" aria-label={`Pictures and video on ${where}`}>
      <p><b>Pictures and video</b></p>
      {e.why ? <p className="faint tiny">{e.why}</p> : working ? null : (
        <>
          <p className="faint tiny">{`Creative Studio can make them on ${where}${e.card ? `’s ${e.card.name}` : ''}. Set up downloads ComfyUI${e.downloadBytes ? ` (${bytes(e.downloadBytes)})` : ''} into your own folder there and checks every file.${e.roomBytes ? ` It needs ${bytes(e.roomBytes)} of room there${e.freeBytes ? `, and ${bytes(e.freeBytes)} is free` : ''}.` : ''}`}</p>
          {press('setup', failed ? 'Try again' : 'Set up', 'Starting…', 'btn sm primary')}
        </>
      )}
      {progress}
    </section>
  );
}

function Chooser({ m, found, busy, saving, onChoose, onClose }: { m: MachineView; found: FoundServer[]; busy?: string; saving: boolean; onChoose?: (m: MachineView, units: string[], labels: Record<string, string>) => void; onClose?: () => void }) {
  const [picked, setPicked] = useState<string[]>(() => (m.machine.servers.length ? m.machine.servers.map((s) => s.unit) : found.filter((f) => f.state === 'running').map((f) => f.unit)));
  const [names, setNames] = useState<Record<string, string>>(() => Object.fromEntries(found.map((f) => [f.unit, m.machine.servers.find((s) => s.unit === f.unit)?.label ?? f.label])));
  if (!found.length) return <p className="faint tiny">{`${m.machine.label} has no model server set up as a service of yours. Lattice Aspect finds Strata, llama.cpp, vLLM, Ollama and SGLang servers that run as systemd user services.`}</p>;
  const units = picked.filter((u) => found.some((f) => f.unit === u));
  return (
    <fieldset className="ocp-choose">
      <legend>{`Model servers found on ${m.machine.label}`}</legend>
      {found.map((f) => (
        <div key={f.unit} className="ocp-found">
          <label>
            <input type="checkbox" checked={picked.includes(f.unit)} disabled={!!busy} onChange={(e) => setPicked((v) => (e.target.checked ? [...v, f.unit] : v.filter((u) => u !== f.unit)))} />
            <span><b>{f.label}</b> <span className="faint tiny">{`${KIND[f.kind]} · ${f.unit.replace(/\.service$/, '')} · port ${f.port} · ${serverWords({ state: f.state, reach: 'yes' }).says.toLowerCase()}`}</span></span>
          </label>
          {picked.includes(f.unit) ? <input className="input" aria-label={`What to call ${f.label}`} value={names[f.unit] ?? ''} maxLength={60} disabled={!!busy} onChange={(e) => setNames((n) => ({ ...n, [f.unit]: e.target.value }))} /> : null}
        </div>
      ))}
      <p><button type="button" className="btn sm primary" disabled={!!busy || (!units.length && !m.machine.servers.length)} onClick={() => onChoose?.(m, units, Object.fromEntries(units.map((u) => [u, names[u]?.trim() ?? ''])))}>{saving ? 'Saving…' : 'Use these'}</button> {onClose ? <button type="button" className="ide-link" onClick={onClose}>Cancel</button> : null}</p>
    </fieldset>
  );
}

/** The computer's readings: a tile a graphics card, one for the processor and one for memory. */
function Readings({ label, r }: { label: string; r: MachineReading }) {
  const programs = r.gpuPrograms.filter((g) => g.memoryMib >= 64).slice(0, 8);
  return (
    <>
      <div className="ocp-readings" role="group" aria-label={`${label} now`}>
        {r.gpus.map((g, i) => <GpuTile key={`${g.name}${i}`} g={g} />)}
        <Tile icon={Cpu} name={r.cpu.name.replace(/\((?:R|TM)\)|CPU|@.*$/g, '').replace(/\s+/g, ' ').trim()} value={r.cpu.busyPercent} text={r.cpu.busyPercent === undefined ? undefined : `${r.cpu.busyPercent}% busy`} sub={[`${r.cpu.threads} threads`, r.cpu.temperatureC === undefined ? undefined : `${r.cpu.temperatureC} °C`]} />
        <Tile icon={MemoryStick} name="Memory" value={(100 * r.memory.usedMib) / r.memory.totalMib} text={`${gb(r.memory.usedMib)} used`} sub={[`of ${gb(r.memory.totalMib)}`]} level />
      </div>
      {r.whole === false ? <p className="sy-warn tiny">{`Not every graphics card on ${label} could be read.`}</p> : null}
      {programs.length ? <p className="faint tiny ocp-programs">{`Also using graphics memory: ${programs.map((g) => `${g.name} (${gb(g.memoryMib)})`).join(', ')}. Lattice Aspect didn’t start ${programs.length > 1 ? 'these' : 'this'}.`}</p> : null}
    </>
  );
}
function GpuTile({ g }: { g: GpuReading }) {
  const full = g.memoryUsedMib !== undefined && g.memoryTotalMib ? (100 * g.memoryUsedMib) / g.memoryTotalMib : undefined;
  return <Tile icon={MonitorCog} name={g.name} value={full} text={full === undefined ? undefined : `${gb(g.memoryUsedMib!)} of ${gb(g.memoryTotalMib!)}`} sub={[g.busyPercent === undefined ? undefined : `${g.busyPercent}% busy`, g.temperatureC === undefined ? undefined : `${g.temperatureC} °C`, g.powerW === undefined ? undefined : `${g.powerW} W`]} level />;
}
/** `level`: how full something is, so nearly full is coloured; a busy processor is only at work. */
function Tile({ icon: Icon, name, value, text, sub, level }: { icon: typeof Cpu; name: string; value?: number; text?: string; sub: Array<string | undefined>; level?: boolean }) {
  const pct = value === undefined ? undefined : Math.max(0, Math.min(100, value));
  return (
    <div className={`sy-meter${level && pct !== undefined ? (pct >= 95 ? ' hot' : pct >= 85 ? ' warm' : '') : ''}`}>
      <div className="sy-meter-head"><Icon size={13} aria-hidden /><span>{name}</span></div>
      {text ? <p className="ocp-figure">{text}</p> : null}
      {pct === undefined ? null : <div className="sy-bar" role="meter" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}><i style={{ width: `${pct}%` }} /></div>}
      <p className="sy-sub">{sub.filter(Boolean).join(' · ')}</p>
    </div>
  );
}
