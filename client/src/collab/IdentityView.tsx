import { useEffect, useId, useState } from 'react';
import { CircleAlert, KeyRound, Lock } from 'lucide-react';
import {
  IDENTITY_BACKUP_MAX_BYTES, IDENTITY_PASSPHRASE_MIN, type IdentityAuthoriseResult, type IdentityConfirm, type IdentityDevice, type IdentityDevices, type IdentityImportPreview, type IdentityLabelHint, type IdentityStatus,
} from '@shared/collab/identity-api';
import type { CollabIdentityGate } from '@shared/collab/api';
import { Modal } from '../components/ui';
import { useApp } from '../store';
import { collabApi } from './api';
import { identityQuery, refreshAfterChange } from './data';
import { checkName, checkPassphrase, commitImport, previewImport, refusalOf, saveBlob, type Refusal } from './flows';
import { CodeDisplay } from './Dialogs';
import { IdChip, StateTag } from './ProjectsView';
import { IDENTITY_ACTION_LABEL, IDENTITY_WORDS, identityScreenState, labelHints, nextStep, problemWords, shortId, whenWords, type IdentityAction, type IdentityScreenState } from './words';

/**
 * Identity for Shared projects (package 3A; the routes are 1D's): create, the states that need the person, backup and
 * restore, this person's devices, lock. No key ever reaches the page: the routes return public ids, labels, states and the
 * codes a person pastes between their own installations. A passphrase lives in its form's state only while the form is
 * open and is cleared as soon as it is sent; it never enters a URL, a store or a query cache.
 */

function Problem({ r }: { r: Refusal | null }) {
  if (!r) return null;
  const next = nextStep(r.code);
  return <p className="sy-bad shp-problem" role="alert"><CircleAlert size={13} aria-hidden /> {r.message}{next ? ` ${next}` : ''}</p>;
}

/** The identity a replacing request names: what the person sees in the confirm and what the service checks. */
const whoWords = (s: IdentityStatus | undefined) => (s?.personId ? `the identity ${shortId(s.personId)}${s.fingerprint ? ` (code ${s.fingerprint})` : ''}${s.profile?.displayName ? `, “${s.profile.displayName}”` : ''}` : 'the identity on this PC');

/**
 * What a replacing request sends back so the service can check it is still what the person saw: the person and device,
 * and for a blocked identity file the exact entry that is in its place (the identity service's third fix pass refuses a
 * confirm for one blocker against another, CONFIRM_STALE).
 */
export function confirmOf(s: IdentityStatus | undefined): { confirm: IdentityConfirm } | Record<string, never> {
  if (!s?.confirmNeeded) return {};
  return { confirm: { personId: s.personId, deviceId: s.deviceId, ...(s.state === 'blocked' && s.blocked?.entry ? { blocked: s.blocked.entry } : {}) } };
}

/** A name with the hints the identity service put beside it (shown cleaned, and said plainly). */
function NameWithHints({ name, hint }: { name: string | null; hint: IdentityLabelHint | undefined }) {
  const hints = labelHints(hint);
  return <>{name ?? <span className="faint">Not set</span>}{hints.map((h) => <span key={h} className="shp-hint">{h}</span>)}</>;
}

// ---------------------------------------------------------------- create

export function CreateForm({ name, deviceLabel, problem, busy, onName, onDevice, onSubmit }: { name: string; deviceLabel: string; problem: Refusal | null; busy: boolean; onName: (v: string) => void; onDevice: (v: string) => void; onSubmit: () => void }) {
  const id = useId();
  const check = checkName(name), devCheck = deviceLabel ? checkName(deviceLabel) : null;
  return <form className="shp-form" onSubmit={(e) => { e.preventDefault(); if (check.ok && (!devCheck || devCheck.ok) && !busy) onSubmit(); }} aria-label="Create an identity">
    <div className="field">
      <label className="label" htmlFor={`${id}-name`}>Your name</label>
      <input id={`${id}-name`} className="input" value={name} onChange={(e) => onName(e.target.value)} aria-describedby={`${id}-name-check`} aria-invalid={!check.ok && !check.empty ? true : undefined} autoComplete="name" />
      <p id={`${id}-name-check`} className={`tiny ${!check.ok && !check.empty ? 'sy-warn' : 'faint'}`} aria-live="polite">{check.ok ? 'This name can be used. You can change it later.' : check.message}</p>
    </div>
    <div className="field">
      <label className="label" htmlFor={`${id}-dev`}>This PC’s label (optional)</label>
      <input id={`${id}-dev`} className="input" value={deviceLabel} onChange={(e) => onDevice(e.target.value)} aria-describedby={`${id}-dev-check`} />
      <p id={`${id}-dev-check`} className={`tiny ${devCheck && !devCheck.ok ? 'sy-warn' : 'faint'}`} aria-live="polite">{devCheck && !devCheck.ok ? devCheck.message : 'How this PC is named in your list of devices.'}</p>
    </div>
    <p className="faint tiny">The key is made and kept on this PC, protected by your Windows sign-in. Back it up once it is made.</p>
    <Problem r={problem} />
    <div className="tl-row"><button type="submit" className="btn primary" disabled={busy || !check.ok || (devCheck !== null && !devCheck.ok)}>{busy ? 'Creating…' : 'Create my identity'}</button></div>
  </form>;
}

// ---------------------------------------------------------------- backup and restore

function BackupDialog({ onClose }: { onClose: () => void }) {
  // the passphrase stays in this dialog's state only, and is cleared once sent
  const [pass, setPass] = useState('');
  const [again, setAgain] = useState('');
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const id = useId();
  const ok = checkPassphrase(pass, again).length === 0;
  const run = async (doc: Document) => {
    setBusy(true); setProblem(null);
    const p = pass;
    setPass(''); setAgain('');
    try { const out = await collabApi.backup(p); saveBlob(doc, out.blob, out.fileName); setDone(out.fileName); refreshAfterChange(); identityQuery.refresh(); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  return <Modal title="Back up your identity" onClose={onClose} footer={<><span className="grow" /><button className="btn ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>{done ? null : <button className="btn primary" form={`${id}-form`} type="submit" disabled={busy || !ok}>{busy ? 'Making the file…' : 'Download the backup'}</button>}</>}>
    {done ? <p role="status">Saved as {done}. Keep it somewhere other than this PC, and keep the passphrase apart from it.</p> : (
      <form id={`${id}-form`} onSubmit={(e) => { e.preventDefault(); if (ok && !busy) void run(e.currentTarget.ownerDocument); }}>
        <BackupBody pass={pass} again={again} problem={problem} onPass={setPass} onAgain={setAgain} />
      </form>
    )}
  </Modal>;
}

/** The backup form: the passphrase twice, what is still wrong with it as it is typed, and what the file is and is not. */
export function BackupBody({ pass, again, problem, onPass, onAgain }: { pass: string; again: string; problem: Refusal | null; onPass: (v: string) => void; onAgain: (v: string) => void }) {
  const id = useId();
  const problems = checkPassphrase(pass, again);
  return <div className="shp-form">
    <p>The backup is a file encrypted with a passphrase you choose. It holds your person key only: not your projects, devices or settings.</p>
    <p><b>A lost passphrase cannot be recovered.</b> Without it nobody, Lattice Aspect included, can open the backup.</p>
    <div className="field"><label className="label" htmlFor={`${id}-p1`}>Passphrase (at least {IDENTITY_PASSPHRASE_MIN} characters)</label><input id={`${id}-p1`} className="input" type="password" autoComplete="new-password" value={pass} onChange={(e) => onPass(e.target.value)} aria-describedby={`${id}-check`} /></div>
    <div className="field"><label className="label" htmlFor={`${id}-p2`}>The same passphrase again</label><input id={`${id}-p2`} className="input" type="password" autoComplete="new-password" value={again} onChange={(e) => onAgain(e.target.value)} aria-describedby={`${id}-check`} /></div>
    <ul id={`${id}-check`} className="tiny shp-checks" aria-live="polite">{problems.length ? problems.map((p) => <li key={p} className="sy-warn">{p}</li>) : <li className="sy-ok">Ready to download.</li>}</ul>
    <Problem r={problem} />
  </div>;
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = String(r.result ?? ''); resolve(s.slice(s.indexOf(',') + 1)); };
    r.onerror = () => reject(new Error('The file could not be read.'));
    r.readAsDataURL(file);
  });
}

function RestoreDialog({ status, onClose }: { status: IdentityStatus | undefined; onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [pass, setPass] = useState('');
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const id = useId();
  const replacing = !!status?.confirmNeeded;
  const tooBig = !!file && file.size > IDENTITY_BACKUP_MAX_BYTES;
  const run = async () => {
    if (!file) return;
    setBusy(true); setProblem(null);
    const p = pass;
    setPass('');
    try {
      const r = await collabApi.restore({ file: await readBase64(file), passphrase: p, ...confirmOf(status) });
      setDone(r.restored.message); identityQuery.refresh(); refreshAfterChange();
    } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  return <Modal title="Restore from a backup" onClose={onClose} footer={<><span className="grow" /><button className="btn ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>{done ? null : <button className={`btn ${replacing ? 'danger' : 'primary'}`} form={`${id}-form`} type="submit" disabled={busy || !file || tooBig || !pass}>{busy ? 'Restoring…' : replacing ? `Replace ${status?.personId ? shortId(status.personId) : 'it'} and restore` : 'Restore'}</button>}</>}>
    {done ? <p role="status">{done}</p> : (
      <form id={`${id}-form`} className="shp-form" onSubmit={(e) => { e.preventDefault(); if (file && pass && !tooBig && !busy) void run(); }}>
        {replacing ? <p className="sy-warn">This replaces {whoWords(status)} on this PC. Its public record is kept as retired. Nothing is deleted.</p> : null}
        <div className="field"><label className="label" htmlFor={`${id}-file`}>Backup file</label><input id={`${id}-file`} className="input" type="file" accept=".lattice-identity" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />{tooBig ? <p className="tiny sy-warn">This file is larger than a backup can be.</p> : null}</div>
        <div className="field"><label className="label" htmlFor={`${id}-pass`}>Its passphrase</label><input id={`${id}-pass`} className="input" type="password" autoComplete="current-password" value={pass} onChange={(e) => setPass(e.target.value)} /></div>
        <p className="faint tiny">A restore makes a new key for this PC. Devices authorised before are not authorised by it: authorise them again afterwards.</p>
        <Problem r={problem} />
      </form>
    )}
  </Modal>;
}

// ---------------------------------------------------------------- devices

export function ImportBody({ preview, problem, own }: { preview: IdentityImportPreview | null; problem: Refusal | null; own?: string | null }) {
  return <div className="shp-form">
    {!preview ? <p className="faint">Paste the code your other copy of Lattice Aspect gave you for this PC. Looking at it saves nothing.</p> : (
      <section className="shp-preview" aria-label="Who issued this code">
        <h4>Issued by</h4>
        <dl className="sy-dl">
          <dt>Person</dt><dd><IdChip id={preview.personId} kind="person" /></dd>
          {preview.offeredName ? <><dt>Name given</dt><dd>“{preview.offeredName}” <span className="faint tiny">(a label the other copy chose; not checked)</span>{labelHints(preview.offeredNameHint).map((h) => <span key={h} className="shp-hint">{h}</span>)}</dd></> : null}
          <dt>For this device</dt><dd><IdChip id={preview.deviceId} kind="device" /></dd>
        </dl>
        <h4>Compare this code</h4>
        <CodeDisplay code={preview.fingerprint} label="Identity comparison code" />
        <p>Your other copy of Lattice Aspect shows its identity’s code under Identity. Import only if the two are the same.</p>
        {own && own !== preview.fingerprint ? <p className="sy-warn">This is not the code of the identity this PC already belongs to.</p> : null}
      </section>
    )}
    <Problem r={problem} />
  </div>;
}

function ImportDialog({ status, onClose }: { status: IdentityStatus | undefined; onClose: () => void }) {
  const [code, setCode] = useState('');
  const [preview, setPreview] = useState<IdentityImportPreview | null>(null);
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const look = async () => { setBusy(true); setProblem(null); try { setPreview(await previewImport(collabApi, code)); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); } };
  const commit = async () => { if (!preview) return; setBusy(true); setProblem(null); try { await commitImport(collabApi, code, preview); setCode(''); identityQuery.refresh(); refreshAfterChange(); onClose(); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); } };
  return <Modal title="Import this device’s authorisation" onClose={onClose} footer={<><span className="grow" /><button className="btn ghost" onClick={onClose}>Cancel</button>{preview ? <><button className="btn ghost" onClick={() => setPreview(null)}>Back</button><button className="btn primary" disabled={busy} onClick={() => void commit()}>{busy ? 'Importing…' : 'The codes match: import'}</button></> : <button className="btn primary" disabled={busy || !code.trim()} onClick={() => void look()}>{busy ? 'Looking…' : 'Look at it'}</button>}</>}>
    {!preview ? <div className="field"><label className="label" htmlFor={`${id}-code`}>Code from your other copy of Lattice Aspect</label><textarea id={`${id}-code`} className="textarea shp-invite-text" rows={3} value={code} onChange={(e) => setCode(e.target.value)} spellCheck={false} autoComplete="off" /></div> : null}
    <ImportBody preview={preview} problem={problem} own={status?.fingerprint ?? null} />
  </Modal>;
}

function AuthoriseDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [code, setCode] = useState('');
  const [label, setLabel] = useState('');
  // the delegation code is shown here once and kept nowhere else
  const [result, setResult] = useState<IdentityAuthoriseResult | null>(null);
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const labelCheck = label ? checkName(label) : null;
  const run = async () => { setBusy(true); setProblem(null); try { setResult(await collabApi.authorise(code.trim(), label.trim() || undefined)); setCode(''); onDone(); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); } };
  return <Modal title="Authorise another device" onClose={onClose} footer={<><span className="grow" />{result ? <button className="btn primary" data-autofocus onClick={onClose}>Done</button> : <><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !code.trim() || (labelCheck !== null && !labelCheck.ok)} onClick={() => void run()}>{busy ? 'Authorising…' : 'Authorise it'}</button></>}</>}>
    {result ? <div className="shp-form" role="status">
      <p>Authorised. Paste this code into the other copy (Identity › Use an identity I have elsewhere › import). It is shown here once.</p>
      <textarea className="textarea shp-invite-text" readOnly rows={4} value={result.delegationCode} aria-label="Code for the other copy" onFocus={(e) => e.currentTarget.select()} />
    </div> : <div className="shp-form">
      <p className="faint">On the other copy, choose Use an identity I have elsewhere: it shows a code. Paste it here.</p>
      <div className="field"><label className="label" htmlFor={`${id}-code`}>The other device’s code</label><input id={`${id}-code`} className="input" value={code} onChange={(e) => setCode(e.target.value)} spellCheck={false} autoComplete="off" /></div>
      <div className="field"><label className="label" htmlFor={`${id}-label`}>Its label (optional)</label><input id={`${id}-label`} className="input" value={label} onChange={(e) => setLabel(e.target.value)} />{labelCheck && !labelCheck.ok ? <p className="tiny sy-warn">{labelCheck.message}</p> : null}</div>
      <Problem r={problem} />
    </div>}
  </Modal>;
}

const DEVICE_STATUS: Record<IdentityDevice['status'], string> = { authorised: 'Authorised', revoked: 'Revoked', expired: 'Expired', invalid: 'Not valid' };

function DevicesSection({ visible }: { visible: boolean }) {
  const [devices, setDevices] = useState<IdentityDevices>();
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [authorising, setAuthorising] = useState(false);
  const ask = useApp((s) => s.ask);
  const load = () => { collabApi.devices().then((d) => { setDevices(d); setProblem(null); }, (e) => setProblem(refusalOf(e))); };
  useEffect(() => { if (visible) load(); }, [visible]);
  const revoke = async (d: IdentityDevice, doc: Document) => {
    const name = d.label ? `“${d.label}”` : `device ${shortId(d.deviceId)}`;
    const r = await ask({ title: `Revoke ${name}?`, message: `${name} stops working for your identity and loses access to every shared project. This can’t be undone. To use it again, authorise it again.`, confirmLabel: `Revoke ${name}`, danger: true, doc });
    if (!r.ok) return;
    try { const out = await collabApi.revoke(d.deviceId); setDevices(out.devices); } catch (e) { setProblem(refusalOf(e)); }
  };
  return <section className="shp-card" aria-label="Your devices">
    <h4>Your devices</h4>
    {!devices && !problem ? <p className="shp-quiet" role="status">Reading your devices…</p> : null}
    <Problem r={problem} />
    {devices ? <ul className="shp-devices">
      {devices.devices.map((d) => <li key={d.deviceId}>
        {d.label ? <span className="shp-name"><b>{d.label}</b>{labelHints(d.labelHint).map((h) => <span key={h} className="shp-hint">{h}</span>)}</span> : null}
        <IdChip id={d.deviceId} kind="device" {...(d.thisDevice ? { extra: 'this PC' } : {})} />
        <span className="grow" />
        <StateTag tone={d.status === 'authorised' ? 'ok' : 'idle'} label={DEVICE_STATUS[d.status]} />
        {!d.thisDevice && d.status === 'authorised' ? <button className="btn sm ghost" onClick={(e) => void revoke(d, e.currentTarget.ownerDocument)} aria-label={`Revoke ${d.label ?? shortId(d.deviceId)}`}>Revoke…</button> : null}
      </li>)}
    </ul> : null}
    <div className="tl-row"><button className="btn sm" onClick={() => setAuthorising(true)}>Authorise another device…</button></div>
    {authorising ? <AuthoriseDialog onClose={() => setAuthorising(false)} onDone={load} /> : null}
  </section>;
}

// ---------------------------------------------------------------- the screen

export interface IdentityCardProps { state: IdentityScreenState; status?: IdentityStatus; onAction: (a: IdentityAction) => void; busy?: string }

/** The state in one or two sentences, with the one or two things that apply (rendered alone in the tests). */
/** What stands in the identity file's place, or which folder on the way is the problem, relative to the data folder. */
function blockedWords(b: NonNullable<IdentityStatus['blocked']>): string {
  if (b.reason === 'folder') return `The folder ${b.path}, in Lattice Aspect’s data folder, is the problem${b.code ? ` (${b.code})` : ''}. Lattice Aspect will not move it.`;
  return `What is there: ${b.path}, in Lattice Aspect’s data folder (${b.reason === 'not-a-file' ? 'not a file' : `Windows refuses it: ${b.code}`}).`;
}

/** The state in one or two sentences, with the one or two things that apply (rendered alone in the tests). */
export function IdentityCard({ state, status, onAction, busy }: IdentityCardProps) {
  const w = IDENTITY_WORDS[state];
  // the recoveries the identity service lists decide what is offered; its `retry` is this page's Try again
  const listed = (a: IdentityAction) => !status || status.recovery.includes(a as never) || (a === 'reload' && status.recovery.includes('retry'));
  const actions = state === 'unreadable' || state === 'partial' || state === 'blocked' ? w.actions.filter(listed) : w.actions;
  return <section className="shp-card shp-state-card" aria-label="Identity state">
    <h3 className="shp-title"><KeyRound size={14} aria-hidden /> {w.title}</h3>
    <p role="status" aria-live="polite">{w.text}</p>
    {/* the problems list names each file precisely; the service's note says the same of the first, so it is shown only without one */}
    {status?.note && !status.problems?.length ? <p className="faint">{status.note}</p> : null}
    {status?.blocked ? <p className="faint tiny">{blockedWords(status.blocked)}</p> : null}
    {status?.problems?.length ? <ul className="shp-pending" aria-label="What could not be read">{status.problems.map((p) => <li key={`${p.file}:${p.path}`}>{problemWords(p)}</li>)}</ul> : null}
    {status?.readOnly ? <p className="sy-warn">{status.readOnly}</p> : null}
    {actions.length && state !== 'none' && state !== 'ready' ? <div className="tl-row">{actions.map((a, i) => <button key={a} className={`btn sm${i === 0 ? ' primary' : ''}`} disabled={!!busy || (!!status?.readOnly && a !== 'reload')} onClick={() => onAction(a)}>{busy === a ? 'Working…' : IDENTITY_ACTION_LABEL[a]}</button>)}</div> : null}
  </section>;
}

export function IdentityView({ gate, visible }: { gate: CollabIdentityGate | undefined; visible: boolean }) {
  const [status, setStatus] = useState<IdentityStatus>();
  const [busyRead, setBusyRead] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [name, setName] = useState('');
  const [deviceLabel, setDeviceLabel] = useState('');
  const [busy, setBusy] = useState<string>();
  const [dialog, setDialog] = useState<'backup' | 'restore' | 'import' | null>(null);
  const ask = useApp((s) => s.ask);
  const load = () => identityQuery.refresh();
  // the identity's own status, read while this view is shown (the projects list's gate says only which state)
  useEffect(() => {
    if (!visible) return;
    const read = () => {
      const s = identityQuery.get();
      if (s.data) setStatus(s.data);
      // a passing failure (503 BUSY: a file held open, Windows slow) is a state of its own; any other is said as a problem
      const passing = !!s.error && /busy|did not answer|try again|just now/i.test(s.error);
      setBusyRead(passing);
      setReadError(s.error && !passing ? s.error : null);
    };
    read();
    return identityQuery.subscribe(read);
  }, [visible]);
  const state = identityScreenState(gate, status, busyRead);
  const act = async (key: string, work: () => Promise<unknown>) => { setBusy(key); setProblem(null); try { await work(); load(); refreshAfterChange(); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(undefined); } };
  const confirmFor = () => confirmOf(status);
  const onAction = async (a: IdentityAction, doc: Document = document) => {
    if (a === 'reload') return load();
    if (a === 'unlock') return void act(a, () => collabApi.unlock());
    if (a === 'restore') return setDialog('restore');
    if (a === 'backup') return setDialog('backup');
    if (a === 'prepare-device') {
      if (status?.state === 'pending') return setDialog('import');
      if (status?.confirmNeeded) {
        const r = await ask({ title: 'Make this PC another device?', message: `This replaces ${whoWords(status)} on this PC with a new device key waiting for authorisation from your other copy of Lattice Aspect. Its public record is kept as retired.`, confirmLabel: `Replace ${shortId(status.personId)}`, danger: true, doc });
        if (!r.ok) return;
      }
      return void act(a, () => collabApi.prepareDevice({ ...confirmFor() }));
    }
    if (a === 'fresh') {
      const r = await ask({ title: 'Start a new identity?', message: `This replaces ${whoWords(status)} with a new person. Shared projects that knew the old identity will not know the new one. Its public record is kept as retired. Nothing is deleted.`, input: { label: 'Your name', required: true, initial: status?.profile?.displayName ?? '' }, confirmLabel: status?.personId ? `Replace ${shortId(status.personId)}` : 'Start a new identity', danger: true, doc });
      if (!r.ok || !r.value) return;
      const check = checkName(r.value);
      if (!check.ok) return setProblem({ message: check.message });
      return void act(a, () => collabApi.fresh({ displayName: check.value, ...confirmFor() }));
    }
    if (a === 'recover-device') {
      if (!status) return;
      const r = await ask({ title: 'Make a new key for this device?', message: `Your person key still reads. This makes a new device key for this PC, signed by it, and revokes the old device ${shortId(status.deviceId)} of ${whoWords(status)}.`, confirmLabel: 'Make a new device key', danger: true, doc });
      if (!r.ok) return;
      return void act(a, () => collabApi.recoverDevice({ personId: status.personId, deviceId: status.deviceId }));
    }
  };
  const lock = async (doc: Document) => {
    const r = await ask({ title: 'Lock your identity?', message: 'Lattice Aspect stops sharing, joining and reconnecting until you unlock it. Nothing is deleted.', confirmLabel: 'Lock', doc });
    if (r.ok) void act('lock', () => collabApi.lock());
  };
  // a name kept under earlier rules is shown cleaned and needs a new one: only the person's own new name replaces it
  const rename = async (doc: Document, which: 'displayName' | 'deviceLabel') => {
    const current = which === 'displayName' ? status?.profile?.displayName ?? '' : status?.deviceLabel ?? '';
    const r = await ask({ title: which === 'displayName' ? 'Choose a new name' : 'Choose a new label for this PC', message: which === 'displayName' ? 'The name other members see. It replaces the one kept from before.' : 'How this PC is named in your list of devices.', input: { label: which === 'displayName' ? 'Your name' : 'This PC’s label', required: true, initial: current }, confirmLabel: 'Save', doc });
    if (!r.ok || !r.value) return;
    const check = checkName(r.value);
    if (!check.ok) return setProblem({ message: check.message });
    void act('rename', () => collabApi.profile({ [which]: check.value }));
  };
  const needsName = !!status?.profile?.needsNewName, needsLabel = !!status?.deviceLabelHint?.needsNewName;
  return <div className="shp-identity shp-page">
    {!status && !readError && !busyRead && gate === undefined ? <p className="shp-quiet" role="status">Reading your identity…</p> : null}
    <IdentityCard state={state} {...(status ? { status } : {})} busy={busy} onAction={(a) => void onAction(a)} />
    {readError ? <div className="shp-card" role="alert"><p className="sy-bad"><CircleAlert size={13} aria-hidden /> Your identity could not be read: {readError}</p><div className="tl-row"><button className="btn sm" onClick={load}>Read again</button></div></div> : null}
    <Problem r={problem} />
    {state === 'none' ? <div className="shp-cols">
      <section className="shp-card" aria-label="Create an identity">
        <h4>Create an identity</h4>
        <CreateForm name={name} deviceLabel={deviceLabel} problem={null} busy={busy === 'create'} onName={setName} onDevice={setDeviceLabel} onSubmit={() => { const c = checkName(name); if (c.ok) void act('create', async () => { await collabApi.create(c.value, deviceLabel.trim() || undefined); setName(''); setDeviceLabel(''); }); }} />
      </section>
      <section className="shp-card" aria-label="Other ways to set it up">
        <h4>Or bring one you have</h4>
        <p>Restore your identity from a backup file, or make this PC another device of an identity you already use on another copy of Lattice Aspect.</p>
        <div className="tl-row"><button className="btn sm" onClick={() => setDialog('restore')}>Restore from a backup…</button><button className="btn sm" disabled={!!busy} onClick={() => void onAction('prepare-device')}>Use an identity I have elsewhere</button></div>
      </section>
    </div> : null}
    {state === 'pending' && status?.deviceCode ? <section className="shp-card" aria-label="This device's code">
      <h4>This PC’s code</h4>
      <p>On the copy of Lattice Aspect that holds your identity, open Identity › Authorise another device and paste this code. It gives you a code back: import it here.</p>
      <div className="tl-row"><code className="shp-devcode">{status.deviceCode}</code></div>
      <div className="tl-row"><button className="btn sm primary" onClick={() => setDialog('import')}>Import the code it gives back…</button></div>
    </section> : null}
    {state === 'ready' && status ? <div className="shp-cols">
      <section className="shp-card" aria-label="Your identity">
        <h4>Your identity</h4>
        <dl className="sy-dl">
          <dt>Name</dt><dd><NameWithHints name={status.profile?.displayName ?? null} hint={status.profile ?? undefined} /></dd>
          <dt>This PC</dt><dd>{status.deviceLabel ? <NameWithHints name={status.deviceLabel} hint={status.deviceLabelHint} /> : <IdChip id={status.deviceId} kind="device" />}</dd>
          <dt>Person</dt><dd><IdChip id={status.personId} kind="person" /></dd>
          <dt>Holds</dt><dd>{status.role === 'person' ? 'Your person key and this device’s key' : 'This device’s key only (your person key is on another copy of Lattice Aspect)'}</dd>
          {status.createdAt ? <><dt>Created</dt><dd>{whenWords(status.createdAt)}</dd></> : null}
          <dt>Last backup</dt><dd className={status.lastBackupAt ? undefined : 'sy-warn'}>{status.lastBackupAt ? whenWords(status.lastBackupAt) : status.role === 'person' ? 'Never: back it up now' : 'Not here (the person key is elsewhere)'}</dd>
        </dl>
        {needsName || needsLabel ? <p className="sy-warn">{needsName ? 'Your name was kept from an earlier version and is shown cleaned: it needs a new name.' : 'This PC’s label was kept from an earlier version and is shown cleaned: it needs a new name.'} Nothing changes until you give one.</p> : null}
        {status.fingerprint ? <><h4>Your identity’s code</h4><CodeDisplay code={status.fingerprint} label="Identity comparison code" /><p className="faint tiny">Every copy of Lattice Aspect with your identity shows this same code: compare it before importing an authorisation.</p></> : null}
        <div className="tl-row">
          {status.role === 'person' ? <button className="btn sm" onClick={() => setDialog('backup')}>Back up…</button> : null}
          {needsName ? <button className="btn sm primary" disabled={!!busy} onClick={(e) => void rename(e.currentTarget.ownerDocument, 'displayName')}>Choose a new name…</button> : null}
          {needsLabel ? <button className="btn sm" disabled={!!busy} onClick={(e) => void rename(e.currentTarget.ownerDocument, 'deviceLabel')}>Choose a new label…</button> : null}
          <button className="btn sm ghost" disabled={!!busy} onClick={(e) => void lock(e.currentTarget.ownerDocument)}><Lock size={12} aria-hidden /> Lock</button>
        </div>
      </section>
      {status.role === 'person' ? <DevicesSection visible={visible} /> : <section className="shp-card" aria-label="Your devices"><h4>Your devices</h4><p className="faint">Your devices are listed and authorised on the copy of Lattice Aspect that holds your person key.</p></section>}
    </div> : null}
    {dialog === 'backup' ? <BackupDialog onClose={() => setDialog(null)} /> : null}
    {dialog === 'restore' ? <RestoreDialog status={status} onClose={() => setDialog(null)} /> : null}
    {dialog === 'import' ? <ImportDialog status={status} onClose={() => setDialog(null)} /> : null}
  </div>;
}
