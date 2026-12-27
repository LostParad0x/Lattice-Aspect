import { useEffect, useId, useState } from 'react';
import { ArrowRightLeft, LifeBuoy, RefreshCw, Server } from 'lucide-react';
import type { HostingStatus, ReconcileItem, RecoveryReport } from '@shared/collab/hosting';
import { useShared } from '../../queries/shared';
import { detailQuery, refreshAfterChange } from '../data';
import { refusalOf, type Refusal } from '../flows';
import { StateTag } from '../ProjectsView';
import { useProjectRead } from '../tabkit/reads';
import { DangerDialog, Device, ReadState, RefusalBanner, Who, peopleOf } from '../tabkit/ui';
import { plural } from '../tabkit/words';
import { hostingApi, reconcileRead, recoveryRead, refreshHosting, statusRead, type Done } from './api';
import { FREEZE_WORDS, MOVE_FLOW, RECOVER_WORDS, ROLE_WORDS, STEP_WORDS, durabilityWords, mb, shortHash, standbyWords } from './words';
import './hosting.css';

/**
 * The shared project's Hosting tab (package 7C, on 7A's routes): who hosts now, the standby replica and its health, Move
 * hosting as a guided flow, recovery from this device's copy, recognising a recovered project, and what a returning old
 * host kept. The move and the recovery are durable state machines in the engine: this tab reads where they stand, so it
 * is safe to leave and come back. Every flow has its loading, refused, disconnected and retry states; everything is
 * reachable by keyboard; colours are the theme's.
 */

type Dialog = { kind: 'move'; to: string } | { kind: 'recover' } | { kind: 'standby-clear' };

export function HostingTab({ projectId, visible = true }: { projectId: string; visible?: boolean }) {
  const status = useProjectRead(statusRead, projectId, '', visible);
  const { data: detail } = useShared(detailQuery(projectId), visible);
  const { people, me } = peopleOf(detail?.people ?? null);
  const s = status.data;
  const isHost = s?.role === 'host' || s?.role === 'recovered';
  const holdsCopy = s?.role === 'standby' || s?.role === 'replica';
  const recovery = useProjectRead(recoveryRead, projectId, '', visible && !!s && holdsCopy);
  const reconcile = useProjectRead(reconcileRead, projectId, '', visible && !!s && isHost && (s.reconcile.pending + s.reconcile.decided) > 0);
  const name = detail?.name ?? 'this project';

  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [dialogRefusal, setDialogRefusal] = useState<Refusal | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [choice, setChoice] = useState<string>('');
  useEffect(() => { setRefusal(null); setNote(null); setChoice(''); setDialog(null); }, [projectId]);

  const refresh = () => { refreshHosting(projectId); refreshAfterChange(projectId); };
  /** Runs a change. What the engine did not do comes back as `done: false` with its reason, shown like a refusal. */
  const run = async (key: string, fn: () => Promise<Done | { done: boolean; reasons?: string[] }>, ok: string, inDialog = false) => {
    setBusy(key); setRefusal(null); setDialogRefusal(null); setNote(null);
    try {
      const r = await fn();
      if (!r.done) {
        const why = 'detail' in r && r.detail ? r.detail : 'reasons' in r && r.reasons?.length ? r.reasons.join(' ') : 'It was not done.';
        (inDialog ? setDialogRefusal : setRefusal)({ message: why });
        return false;
      }
      setNote(ok); setDialog(null); return true;
    } catch (error) { (inDialog ? setDialogRefusal : setRefusal)(refusalOf(error)); return false; }
    finally { setBusy(null); refresh(); }
  };

  return <div className="shp p3-tab ho-tab" aria-label="Hosting of this shared project">
    <div className="shp-scroll">
      <div className="shp-page p3-page">
        <div className="p3-head"><h3><Server size={15} aria-hidden /> Hosting</h3><span className="grow" /><button className="btn sm ghost" onClick={refresh} aria-label="Read the hosting view again"><RefreshCw size={12} aria-hidden /> Refresh</button></div>
        {note ? <p className="shp-banner ho-note" role="status">{note}</p> : null}
        <RefusalBanner refusal={refusal} onDismiss={() => setRefusal(null)} />
        <ReadState read={status} what="where this project is hosted" onRetry={() => statusRead.refresh(projectId)}>
          {(st) => { const sideHas = (st.replicaState === 'recovered' && !!st.offered) || holdsCopy || st.role === 'superseded' || (isHost && (st.lineage.length > 0 || st.reconcile.pending + st.reconcile.decided > 0));
            // With nothing else for the second column (a plain host), Move hosting takes it, so the page is not one narrow column.
            const moveLeft = sideHas;
            const moveCard = isHost || st.move ? <MoveCard st={st} busy={busy}
              onStart={(to) => setDialog({ kind: 'move', to })}
              onCancel={() => void run('cancel', () => hostingApi.cancel(projectId), 'The move was cancelled. Changes are accepted again.')} /> : null;
            return <>
            {holdsCopy && st.replicaState && st.replicaState !== 'connected' && st.replicaState !== 'recovered'
              ? <p className="shp-banner warn" role="status">This device is not connected to the host just now ({st.replicaState.replace(/-/g, ' ')}). What it shows is what it last heard. It keeps trying.</p> : null}
            <div className="shp-cols p3-cols">
              <div className="shp-col">
                <HostCard st={st} />
                <StandbyCard st={st} busy={busy} choice={choice} onChoice={setChoice}
                  onChoose={(d) => void run('standby', () => hostingApi.standby(projectId, d), 'The standby was chosen. It copies the project in the background.')}
                  onClear={() => setDialog({ kind: 'standby-clear' })}
                  onOffer={() => void run('ready', () => hostingApi.ready(projectId), 'This device told the host it can keep the whole project.')} />
                {moveLeft ? moveCard : null}
              </div>
              <div className="shp-col">
                {moveLeft ? null : moveCard}
                {st.replicaState === 'recovered' && st.offered ? <RecogniseCard st={st} busy={busy} onRecognise={() => void run('recognise', () => hostingApi.recognise(projectId, st.offered!.incarnationId), 'This device follows the recovered project now.')} /> : null}
                {holdsCopy ? <RepointCard detail={detail?.people ?? null} st={st} busy={busy} onRepoint={(peer, addrs) => void run('repoint', () => hostingApi.repoint(projectId, peer, addrs), 'This device now follows that device as the host.')} /> : null}
                {holdsCopy ? <RecoveryCard read={recovery} onRetry={() => recoveryRead.refresh(projectId)} onRecover={() => setDialog({ kind: 'recover' })} /> : null}
                {st.role === 'superseded' ? <SupersededCard st={st} busy={busy} onJoin={() => void run('join', () => hostingApi.join(projectId), 'This device follows the recovered project as a member now.')} /> : null}
                {isHost && st.lineage.length ? <LineageCard st={st} /> : null}
                {isHost && (st.reconcile.pending + st.reconcile.decided) > 0 ? <ReconcileCard read={reconcile} people={people} me={me} busy={busy} onRetry={() => reconcileRead.refresh(projectId)}
                  onDecide={(id, accept) => void run(`rc-${id}`, () => hostingApi.decide(projectId, id, accept), accept ? 'Taken into the project as a new change.' : 'Left out of the project.')} /> : null}
              </div>
            </div>
          </>; }}
        </ReadState>
      </div>
    </div>
    {dialog?.kind === 'move' ? <DangerDialog title="Move hosting" confirmLabel="Move hosting" busy={busy === 'move'} refusal={dialogRefusal}
      effects={[`The device ${dialog.to.slice(-8)} becomes the host of ${name}.`, ...FREEZE_WORDS]}
      limits={['It does not copy anyone’s private files, sign-ins or notes.', 'It does not stop work already running on members’ devices.']}
      onClose={() => { setDialog(null); setDialogRefusal(null); }}
      onConfirm={() => void run('move', () => hostingApi.move(projectId, dialog.to), 'The move started. Its steps show below. You can leave this tab and come back.', true)} /> : null}
    {dialog?.kind === 'recover' ? <DangerDialog title="Recover this project from this device’s copy" confirmLabel="Recover the project" busy={busy === 'recover'} refusal={dialogRefusal} typeToConfirm={name}
      effects={RECOVER_WORDS}
      limits={['It does not delete anything the old host holds.', 'It does not bring back changes this copy never received.']}
      onClose={() => { setDialog(null); setDialogRefusal(null); }}
      onConfirm={() => void run('recover', () => hostingApi.recover(projectId), 'This PC hosts the recovered project now. Tell the members: their devices ask them to recognise it.', true)} /> : null}
    {dialog?.kind === 'standby-clear' ? <DangerDialog title="Stop keeping a standby" confirmLabel="Stop the standby" busy={busy === 'standby'} refusal={dialogRefusal}
      effects={['No other device keeps a copy of the whole project. If this PC is lost, the project cannot be recovered from a standby.']}
      onClose={() => { setDialog(null); setDialogRefusal(null); }}
      onConfirm={() => void run('standby', () => hostingApi.standby(projectId, null), 'The standby was cleared.', true)} /> : null}
  </div>;
}

type People = ReturnType<typeof peopleOf>['people'];

function HostCard({ st }: { st: HostingStatus }) {
  const d = durabilityWords(st.durability);
  const hostHere = !!st.authority && st.authority.hostDeviceId === st.device;
  return <section className="shp-card" aria-labelledby="ho-host-h">
    <h4 id="ho-host-h">Who hosts it</h4>
    {st.authority ? <dl className="ho-facts">
      <dt>Host</dt><dd><Device deviceId={st.authority.hostDeviceId} here={hostHere} /></dd>
      <dt>This PC</dt><dd>{ROLE_WORDS[st.role]}</dd>
      <dt>Hosting turn</dt><dd>{st.authority.epoch}{st.lineage.length ? <span className="faint"> · a recovered continuation</span> : null}</dd>
      {st.role === 'host' || st.role === 'recovered' ? <><dt>Changes kept</dt><dd><StateTag tone={d.tone} label={d.label} /> <span className="ho-about">{d.about}</span></dd></> : null}
      {st.content ? <><dt>What it holds</dt><dd>{plural(st.content.documents, 'document')}, {plural(st.content.blobs, 'file')} ({mb(st.content.blobBytes)}){st.content.notHeld ? <span className="faint"> · {plural(st.content.notHeld, 'file')} named by the project and not here yet</span> : null}</dd></> : null}
    </dl> : <p className="shp-quiet">This device has not greeted the host yet.</p>}
    {st.recovered ? <p className="p3-note">Recovered here from the copy of <Device deviceId={st.recovered.from} />.{st.recovered.knownMissing ? ` ${plural(st.recovered.knownMissing, 'change')} the old host had were not in the copy.` : ''} The old host was not proven to have stopped.</p> : null}
    {st.superseded ? <p className="p3-note">Continued on another device as a recovered project.</p> : null}
  </section>;
}

function StandbyCard({ st, busy, choice, onChoice, onChoose, onClear, onOffer }: { st: HostingStatus; busy: string | null; choice: string; onChoice: (v: string) => void; onChoose: (d: string) => void; onClear: () => void; onOffer: () => void }) {
  const isHost = st.role === 'host' || st.role === 'recovered';
  const w = standbyWords(st.standby, isHost);
  const selectId = useId();
  const ready = (st.candidates ?? []).filter((c) => c.ready && c.deviceId !== st.standby.deviceId);
  return <section className="shp-card" aria-labelledby="ho-sb-h">
    <h4 id="ho-sb-h">Standby copy</h4>
    {st.standby.deviceId ? <p className="ho-line"><Device deviceId={st.standby.deviceId} here={st.standby.deviceId === st.device} /> <StateTag tone={w.tone} label={w.label} /></p> : <p className="ho-line"><StateTag tone={w.tone} label={w.label} /></p>}
    <p className="ho-about">{w.about}</p>
    {st.standby.missing !== null && st.standby.missing > 0 && st.standby.state !== 'none' ? <p className="p3-note">Missing {plural(st.standby.missing, 'change')} this host accepted.</p> : null}
    {st.standby.lastSeenAt ? <p className="p3-note">Last heard from {new Date(st.standby.lastSeenAt).toLocaleTimeString()}.</p> : null}
    {isHost ? <div className="ho-row">
      {ready.length ? <>
        <label className="label" htmlFor={selectId}>Keep the standby on</label>
        <select id={selectId} className="input" value={choice} onChange={(e) => onChoice(e.target.value)}>
          <option value="">Choose a device</option>
          {ready.map((c) => <option key={c.deviceId} value={c.deviceId}>{c.label} · {c.deviceId.slice(-8)}</option>)}
        </select>
        <button className="btn sm primary" disabled={!choice || busy === 'standby'} onClick={() => onChoose(choice)}>{busy === 'standby' ? 'Choosing…' : 'Choose'}</button>
      </> : <p className="p3-note">No other device can keep it yet. A member’s device offers itself from its own Hosting tab.</p>}
      {st.standby.deviceId ? <button className="btn sm ghost" onClick={onClear} disabled={busy === 'standby'}>Stop the standby</button> : null}
    </div> : null}
    {!isHost && (st.role === 'replica' || st.role === 'standby') ? <div className="ho-row">
      <button className="btn sm" onClick={onOffer} disabled={busy === 'ready'}>{busy === 'ready' ? 'Telling the host…' : 'Offer this device to keep the project'}</button>
      <span className="p3-note">The owner can then make it the standby, or move hosting to it.</span>
    </div> : null}
  </section>;
}

function MoveCard({ st, busy, onStart, onCancel }: { st: HostingStatus; busy: string | null; onStart: (to: string) => void; onCancel: () => void }) {
  const [to, setTo] = useState('');
  const groupId = useId();
  const m = st.move;
  const active = m && !['retired', 'cancelled', 'failed', 'accepted'].includes(m.step);
  const at = m ? MOVE_FLOW.indexOf(m.step === 'accepted' ? 'retired' : m.step) : -1;
  const isHost = st.role === 'host' || st.role === 'recovered';
  return <section className="shp-card" aria-labelledby="ho-mv-h">
    <h4 id="ho-mv-h"><ArrowRightLeft size={13} aria-hidden /> Move hosting</h4>
    {m ? <div className="ho-move" aria-live="polite">
      <p className="ho-line">{m.to === st.device ? <>Hosting is moving <b>to this PC</b> from <Device deviceId={m.from} /></> : <>Moving to <Device deviceId={m.to} /></>} · <b>{STEP_WORDS[m.step].label}</b></p>
      <ol className="ho-steps">
        {MOVE_FLOW.map((step, i) => <li key={step} className={m.step === 'cancelled' || m.step === 'failed' ? 'off' : i < at ? 'done' : i === at ? 'now' : ''} aria-current={i === at ? 'step' : undefined}>
          <span className="ho-step-label">{STEP_WORDS[step].label}</span>{i === at ? <span className="ho-about">{STEP_WORDS[step].about}</span> : null}
        </li>)}
      </ol>
      {m.step === 'cancelled' || m.step === 'failed' ? <p className="shp-banner warn" role="status">{STEP_WORDS[m.step].about}{m.reason ? ` ${m.reason}` : ''}</p> : m.reason ? <p className="p3-note">{m.reason}</p> : null}
      {active && isHost && (m.step === 'preflight' || m.step === 'transferring' || m.step === 'verified') ? <p className="shp-banner ho-freeze" role="status">Changes are paused for everyone until the copy is done. They are not lost: they wait on each person’s device.</p> : null}
      {active && isHost && m.step !== 'fenced' ? <button className="btn sm ghost" onClick={onCancel} disabled={busy === 'cancel'}>{busy === 'cancel' ? 'Cancelling…' : 'Cancel the move'}</button> : null}
    </div> : null}
    {isHost && !active ? <>
      <p className="ho-about">Hand hosting to another device of a member who can keep the whole project. Moving it is safe to leave half way: it carries on, or says why it stopped.</p>
      {(st.candidates ?? []).length ? <fieldset className="shp-fieldset ho-choices" aria-labelledby={groupId}>
        <legend id={groupId}>The device to host it</legend>
        {(st.candidates ?? []).map((c) => <label key={c.deviceId} className={`ho-choice${c.ready ? '' : ' off'}`}>
          <input type="radio" name="ho-move-to" value={c.deviceId} checked={to === c.deviceId} disabled={!c.ready} onChange={() => setTo(c.deviceId)} />
          <span><b>{c.label}</b> <Device deviceId={c.deviceId} /> {c.ready ? <StateTag tone="ok" label="Can host" /> : <><StateTag tone="idle" label="Cannot host" /> <span className="ho-about">{c.reason}</span></>}</span>
        </label>)}
      </fieldset> : <p className="p3-note">No other device of a member is known to this project yet. A device that joined and offered itself appears here.</p>}
      <ul className="ho-freeze-list">{FREEZE_WORDS.map((f) => <li key={f}>{f}</li>)}</ul>
      <button className="btn sm primary" disabled={!to || busy === 'move'} onClick={() => onStart(to)}>Move hosting…</button>
    </> : null}
  </section>;
}

function RecogniseCard({ st, busy, onRecognise }: { st: HostingStatus; busy: string | null; onRecognise: () => void }) {
  return <section className="shp-card ho-attention" aria-labelledby="ho-rc-h">
    <h4 id="ho-rc-h"><LifeBuoy size={13} aria-hidden /> Recovered on another device</h4>
    <p>The owner recovered this project from a copy on <Device deviceId={st.offered!.hostDeviceId} />. It continues there as a new incarnation.</p>
    <p className="ho-about">Recognise it to follow it. Changes this device made that may have reached the old host are listed for you to check. They’re never sent again unless you choose to. Changes it never sent go to the new host.</p>
    <button className="btn sm primary" onClick={onRecognise} disabled={busy === 'recognise'}>{busy === 'recognise' ? 'Recognising…' : 'Recognise and follow it'}</button>
  </section>;
}

function RepointCard({ detail, st, busy, onRepoint }: { detail: Array<{ personId: string; label: string | null; devices: Array<{ deviceId: string }> }> | null; st: HostingStatus; busy: string | null; onRepoint: (peer: string, addrs: string[]) => void }) {
  const [peer, setPeer] = useState('');
  const [addrs, setAddrs] = useState('');
  const sel = useId(), area = useId();
  const devices = (detail ?? []).flatMap((p) => p.devices.map((d) => ({ deviceId: d.deviceId, label: p.label ?? 'A member' }))).filter((d) => d.deviceId !== st.device && d.deviceId !== st.authority?.hostDeviceId);
  if (!devices.length) return null;
  return <section className="shp-card" aria-labelledby="ho-rp-h">
    <h4 id="ho-rp-h">The host is gone?</h4>
    <p className="ho-about">If the owner recovered the project on another device, point this device at it. It asks you to recognise the recovered project before following it.</p>
    <div className="ho-form">
      <label className="label" htmlFor={sel}>The device that hosts it now</label>
      <select id={sel} className="input" value={peer} onChange={(e) => setPeer(e.target.value)}>
        <option value="">Choose a device</option>
        {devices.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label} · {d.deviceId.slice(-8)}</option>)}
      </select>
      <label className="label" htmlFor={area}>Its addresses, if you were given them (one a line)</label>
      <textarea id={area} className="input" rows={2} value={addrs} onChange={(e) => setAddrs(e.target.value)} spellCheck={false} />
      <div><button className="btn sm" disabled={!peer || busy === 'repoint'} onClick={() => onRepoint(peer, addrs.split(/\s+/).filter(Boolean).slice(0, 8))}>{busy === 'repoint' ? 'Pointing…' : 'Follow that device'}</button></div>
    </div>
  </section>;
}

function RecoveryCard({ read, onRetry, onRecover }: { read: { data?: RecoveryReport; error?: string }; onRetry: () => void; onRecover: () => void }) {
  return <section className="shp-card" aria-labelledby="ho-rec-h">
    <h4 id="ho-rec-h"><LifeBuoy size={13} aria-hidden /> Recover from this device’s copy</h4>
    <ReadState read={read} what="what this device’s copy holds" onRetry={onRetry}>
      {(r) => <>
        {r.lastConfirmed ? <dl className="ho-facts">
          <dt>Last confirmed change</dt><dd>number {r.lastConfirmed.seq} <span className="faint">({shortHash(r.lastConfirmed.hash)}, hosting turn {r.lastConfirmed.epoch})</span></dd>
          <dt>Checked</dt><dd>{r.integrity === 'verified' ? <StateTag tone="ok" label="Every change checked" /> : <StateTag tone="bad" label={r.integrity === 'broken' ? 'Damaged' : 'Empty'} />}{r.coverage !== 'complete' ? <span className="faint"> · does not start at the beginning</span> : null}</dd>
          <dt>Known missing</dt><dd>{r.knownMissing ? `${plural(r.knownMissing, 'change')} the old host had` : 'Nothing known'}{r.lastHeardFromHostAt ? <span className="faint"> · host last heard {new Date(r.lastHeardFromHostAt).toLocaleString()}</span> : null}</dd>
          {r.content ? <><dt>Files</dt><dd>{r.content.missing ? `${plural(r.content.missing, 'file')} of ${r.content.referenced} not on this device (${mb(r.content.missingBytes)})` : `All ${plural(r.content.referenced, 'file')} here`}</dd></> : null}
        </dl> : <p className="shp-quiet">This device holds no copy of the project’s history.</p>}
        {r.documents?.length ? <><h5 className="ho-sub">Documents</h5><ul className="ho-docs">{r.documents.map((d) => <li key={d.docId}>
          <span className="ho-doc-path">{d.path}</span>
          {d.held ? <span className="faint">up to change {d.held.lastSeq}</span> : <span className="faint">not on this device</span>}
          {d.knownMissing ? <StateTag tone="warn" label={d.held ? 'Older than its last checkpoint' : 'Missing'} /> : <StateTag tone="ok" label="Held" />}
        </li>)}</ul></> : null}
        {r.uncertainWork.length ? <><h5 className="ho-sub">Work whose outcome is not known</h5><ul className="ho-docs">{r.uncertainWork.map((w) => <li key={w.runId}><code>{w.runId.slice(-10)}</code> <span className="faint">{w.status.replace(/-/g, ' ')} on</span> <Device deviceId={w.agentDeviceId} /></li>)}</ul><p className="p3-note">Check what each one did before asking for it again. It may already have taken effect.</p></> : null}
        {r.canRecover ? <><ul className="ho-freeze-list">{RECOVER_WORDS.map((w) => <li key={w}>{w}</li>)}</ul><button className="btn sm danger" onClick={onRecover}>Recover the project…</button></>
          : <ul className="p3-effects quiet">{r.reasons.map((x) => <li key={x}>{x}</li>)}</ul>}
      </>}
    </ReadState>
  </section>;
}

function SupersededCard({ st, busy, onJoin }: { st: HostingStatus; busy: string | null; onJoin: () => void }) {
  return <section className="shp-card ho-attention" aria-labelledby="ho-sup-h">
    <h4 id="ho-sup-h">This PC no longer hosts it</h4>
    <p>The owner recovered the project on another device while this PC was away. {st.superseded?.divergent ? `${plural(st.superseded.divergent, 'change')} this PC accepted after that point went there for the owner to look at.` : ''}</p>
    <button className="btn sm primary" onClick={onJoin} disabled={busy === 'join'}>{busy === 'join' ? 'Joining…' : 'Follow the recovered project'}</button>
  </section>;
}

function LineageCard({ st }: { st: HostingStatus }) {
  return <section className="shp-card" aria-labelledby="ho-lin-h">
    <h4 id="ho-lin-h">Continued from</h4>
    <ul className="ho-docs">{st.lineage.map((l) => <li key={l.incarnationId}>
      <span>From change {l.seq} of the copy hosted by</span> <Device deviceId={l.hostDeviceId} /> <span className="faint">· recovered on</span> <Device deviceId={l.recoveredOn} />
      {l.knownMissing ? <span className="faint"> · {plural(l.knownMissing, 'change')} known missing</span> : null}
    </li>)}</ul>
  </section>;
}

function ReconcileCard({ read, people, me, busy, onRetry, onDecide }: { read: { data?: ReconcileItem[]; error?: string }; people: People; me: string | null; busy: string | null; onRetry: () => void; onDecide: (id: string, accept: boolean) => void }) {
  return <section className="shp-card" aria-labelledby="ho-rcl-h">
    <h4 id="ho-rcl-h">What the old host kept</h4>
    <p className="ho-about">The old host accepted these after the point this project was recovered from. Take each in as a new change (it is checked as one) or leave it out. Nothing here is in the project until you take it.</p>
    <ReadState read={read} what="what the old host kept" isEmpty={(d) => d.length === 0} empty={<p className="shp-quiet">Nothing is waiting.</p>} onRetry={onRetry}>
      {(items) => <ul className="ho-items">{items.map((i) => <li key={i.id} className={`ho-item ${i.status}`}>
        <div className="ho-item-head"><b>{kindOf(i.type)}</b> <span className="faint">by</span> <Who personId={i.actor.personId} people={people} me={me} compact /> <span className="faint">on</span> <Device deviceId={i.actor.deviceId} /></div>
        <div className="p3-note">Change {i.seq} of the old incarnation, {new Date(i.issuedAt).toLocaleString()}{summaryOf(i.payload)}</div>
        {i.status === 'pending' ? <div className="ho-row">
          <button className="btn sm primary" disabled={busy === `rc-${i.id}`} onClick={() => onDecide(i.id, true)}>Take it in</button>
          <button className="btn sm ghost" disabled={busy === `rc-${i.id}`} onClick={() => onDecide(i.id, false)}>Leave it out</button>
        </div> : <div className="p3-note">{i.status === 'accepted' ? (i.outcome?.status === 'accepted' ? <StateTag tone="ok" label="Taken in" /> : <StateTag tone="warn" label={`Not taken: ${(i.outcome?.code ?? 'refused').replace(/-/g, ' ')}`} />) : <StateTag tone="idle" label="Left out" />}</div>}
      </li>)}</ul>}
    </ReadState>
  </section>;
}

const KINDS: Record<string, string> = { 'resource.declare': 'Added an item', 'resource.update': 'Changed an item', 'room.message': 'A message', 'doc.create': 'Created a document', 'artifact.create': 'Added a file' };
const kindOf = (type: string): string => KINDS[type] ?? type.replace(/[._]/g, ' ');
function summaryOf(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const p = payload as Record<string, unknown>;
  const name = typeof p.name === 'string' ? p.name : typeof p.path === 'string' ? p.path : typeof p.body === 'string' ? p.body : null;
  return name ? `: “${name.slice(0, 80)}”` : '';
}
