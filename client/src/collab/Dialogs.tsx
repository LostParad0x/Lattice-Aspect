import { BrowsePath } from '../setup/BrowsePath';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Copy } from 'lucide-react';
import { ROLE_LABEL } from '@shared/collab/access';
import type { CollabConnectionView, CollabInvitationAnswer, CollabInviteRole, CollabJoinPreview, CollabProjectDetail, CollabReachSummary, CollabSharePreview, CollabShareAnswer } from '@shared/collab/api';
import type { IdentityFloorPreview } from '@shared/collab/identity-api';
import { COLLAB_INVITATION_DEFAULT_MINUTES } from '@shared/collab/api';
import { Modal } from '../components/ui';
import { useShared } from '../queries/shared';
import { desktop } from '../workspaces/desktop';
import { useApp } from '../store';
import { collabApi, newRequestKey } from './api';
import { detailQuery, refreshAfterChange } from './data';
import {
  SHARE_RECOVERED, afterJoin, checkName, inviteProblems, joinDestination, joinRefusalWords, makeInvitation, previewFloor, previewJoin, raiseFloor, refusalOf, relayReady, voidedNames,
  type InviteForm, type Refusal,
} from './flows';
import { IdChip, StateTag, projectName } from './ProjectsView';
import { HOST_ADDRESS_WORDS, HOST_ELSEWHERE, INVITE_ROLES, LIFETIMES, ROLE_ABOUT, ROUTER_SENTENCE, addressWords, codeGroups, firewallWords, nextStep, projectWords, reachWords, whenWords } from './words';

/**
 * The Shared projects dialogs (package 3A): share, invite, join and the floor. Each holds what it is shown (an
 * invitation's text and code, a pasted invitation) in its own state only while it is open: closing it unmounts it and
 * nothing is kept in a store, a query cache or a URL. Every dialog renders through Modal, which places it in the document
 * of the window it was opened from (a popout has its own), traps focus, closes on Escape and returns focus on close.
 */

/** Copies text from the window the button is in (a popout window has its own clipboard access). */
function CopyButton({ text, label }: { text: string; label: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const toast = useApp((s) => s.toast);
  const copy = async () => {
    const nav = ref.current?.ownerDocument.defaultView?.navigator ?? navigator;
    try { await nav.clipboard.writeText(text); toast('Copied', 'ok'); } catch { toast('Copying isn’t available here. Select the text and copy it yourself.', 'warn'); }
  };
  return <button ref={ref} type="button" className="btn sm" onClick={() => void copy()}><Copy size={12} aria-hidden /> {label}</button>;
}

/** A comparison code, large and in its groups; read out as its groups. */
export function CodeDisplay({ code, label }: { code: string; label: string }) {
  const groups = codeGroups(code);
  return <div className="shp-code" role="group" aria-label={`${label}: ${groups.join(', ')}`}>{groups.map((g, i) => <span key={i} aria-hidden>{g}</span>)}</div>;
}

/**
 * Package Z2: whether people on other networks can reach this PC, once, in plain words: the router's answer, the firewall's
 * one prompt, and, when this network cannot host, what works instead.
 */
export function ReachNote({ reach }: { reach: CollabReachSummary }) {
  const w = reachWords(reach), fw = firewallWords(reach.firewall);
  return <section className={`shp-reach ${w.tone}`} aria-label="Reaching this PC from other networks">
    <h4><StateTag tone={w.tone} label={w.title} /></h4>
    {w.lines.map((l) => <p key={l}>{l}</p>)}
    {w.elsewhere ? <><p className="faint">What works instead:</p><ul>{HOST_ELSEWHERE.map((l) => <li key={l}>{l}</li>)}</ul></> : null}
    {fw ? <p className={reach.firewall === 'blocked' ? 'sy-warn' : 'faint'}>{fw}</p> : null}
  </section>;
}

function Problem({ r }: { r: Refusal | null }) {
  if (!r) return null;
  const next = nextStep(r.code);
  return <p className="sy-bad shp-problem" role="alert">{r.message}{next ? ` ${next}` : ''}</p>;
}

// ---------------------------------------------------------------- share

export interface ShareBodyProps {
  step: 'choose' | 'preview' | 'done';
  projects: ReadonlyArray<{ id: string; name: string }>;
  localProjectId: string;
  name: string;
  preview: CollabSharePreview | null;
  answer: CollabShareAnswer | null;
  problem: Refusal | null;
  onPick: (id: string) => void;
  onName: (name: string) => void;
}

export function ShareBody({ step, projects, localProjectId, name, preview, answer, problem, onPick, onName }: ShareBodyProps) {
  const pid = useId(), nid = useId();
  const check = name ? checkName(name) : null;
  if (step === 'done' && answer) {
    return <div className="shp-form" role="status" aria-live="polite">
      <p><b>“{answer.name}” is shared.</b> This PC hosts it and you are its owner.</p>
      {answer.recovered ? <p>{SHARE_RECOVERED}</p> : null}
      <p className="faint">{answer.content.note}</p>
      <p className="faint">This PC isn’t open to the network yet. Invite someone to let them reach it.</p>
    </div>;
  }
  return <div className="shp-form">
    <p className="faint">Sharing makes a shared project from one of your local projects, hosted on this PC. You can then invite people to it.</p>
    <div className="field">
      <label className="label" htmlFor={pid}>Local project</label>
      <select id={pid} className="input" value={localProjectId} onChange={(e) => onPick(e.target.value)} disabled={step !== 'choose'}>
        <option value="">Choose a project…</option>
        {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      {!projects.length ? <p className="faint tiny">You have no local projects yet. Make one with New project first.</p> : null}
    </div>
    <div className="field">
      <label className="label" htmlFor={nid}>Name others will see</label>
      <input id={nid} className="input" value={name} onChange={(e) => onName(e.target.value)} placeholder={preview?.localName ?? 'The local project’s name'} aria-describedby={`${nid}-check`} aria-invalid={check && !check.ok ? true : undefined} disabled={step === 'done'} />
      <p id={`${nid}-check`} className={`tiny ${check && !check.ok ? 'sy-warn' : 'faint'}`} aria-live="polite">{check ? (check.ok ? 'This name can be used.' : check.message) : 'Leave it empty to use the local project’s name.'}</p>
    </div>
    {preview ? (
      <section className="shp-preview" aria-label="What sharing does">
        <h4>What sharing does</h4>
        <ul>{preview.what.map((w) => <li key={w}>{w}</li>)}</ul>
        {/* the service's sentences already say it when they hold the content note; said once, never twice */}
        {preview.what.includes(preview.content.note) ? null : <p><b>{preview.content.note}</b></p>}
        {preview.alreadyShared ? <p className="sy-warn">This local project is already shared as “{preview.alreadyShared}”.</p> : null}
        {preview.identity !== 'ready' ? <p className="sy-warn">Your identity is not ready ({preview.identity}): set it up in Identity first.</p> : null}
        <p>{ROUTER_SENTENCE}</p>
        <p className="faint">Then you get a link and an invite code to send. The person who opens it joins with nothing to set up: on the same network, or from another one through your router.</p>
      </section>
    ) : null}
    <Problem r={problem} />
  </div>;
}

/** Package Z2: the invitation Share makes by itself: a contributor, the default lifetime, reached automatically. */
export const AUTO_INVITE: InviteForm = { role: 'contributor', lifetimeMinutes: COLLAB_INVITATION_DEFAULT_MINUTES, route: { kind: 'auto' } };

export function ShareDialog({ projects, initial, onClose, onShared }: { projects: ReadonlyArray<{ id: string; name: string }>; initial?: string; onClose: () => void; onShared: (answer: CollabShareAnswer, inviteNow: boolean) => void }) {
  const [localProjectId, setLocal] = useState(initial ?? '');
  const [name, setName] = useState('');
  const [preview, setPreview] = useState<CollabSharePreview | null>(null);
  const [answer, setAnswer] = useState<CollabShareAnswer | null>(null);
  // package Z2: Share gives the link and the code at once; the invitation lives here only, as in the Invite dialog
  const [invitation, setInvitation] = useState<CollabInvitationAnswer | null>(null);
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  // one key for this dialog's share: pressing Share again after a lost answer makes one project, not two
  const key = useRef(newRequestKey());
  const inviteKey = useRef(newRequestKey());
  const step = answer ? 'done' : preview ? 'preview' : 'choose';
  const nameOk = !name || checkName(name).ok;
  const look = async () => {
    setBusy(true); setProblem(null);
    try { setPreview(await collabApi.previewShare(localProjectId, name.trim() || undefined)); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  const invite = async (projectId: string) => {
    try { setInvitation(await makeInvitation(collabApi, projectId, AUTO_INVITE, inviteKey.current)); refreshAfterChange(projectId); } catch (e) { setProblem(refusalOf(e)); }
  };
  const share = async () => {
    setBusy(true); setProblem(null);
    try { const a = await collabApi.share(localProjectId, name.trim() || undefined, key.current); setAnswer(a); refreshAfterChange(a.projectId); await invite(a.projectId); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  const footer = <>
    <span className="grow" />
    {step === 'done' && answer ? <>
      {invitation ? <button className="btn primary" data-autofocus onClick={() => onShared(answer, false)}>Done: I have sent it</button> : <>
        <button className="btn ghost" onClick={() => onShared(answer, false)}>Close</button>
        <button className="btn primary" data-autofocus disabled={busy} onClick={() => { setBusy(true); setProblem(null); void invite(answer.projectId).finally(() => setBusy(false)); }}>{busy ? 'Making the link…' : 'Make the link again'}</button>
      </>}
    </> : <>
      <button className="btn ghost" onClick={onClose}>Cancel</button>
      {step === 'preview' ? <button className="btn ghost" disabled={busy} onClick={() => setPreview(null)}>Back</button> : null}
      {step === 'choose'
        ? <button className="btn primary" disabled={busy || !localProjectId || !nameOk} onClick={() => void look()}>{busy ? 'Looking…' : 'Next: what sharing does'}</button>
        : <button className="btn primary" disabled={busy || !!preview?.alreadyShared || preview?.identity !== 'ready'} onClick={() => void share()}>{busy ? 'Sharing…' : 'Share it'}</button>}
    </>}
  </>;
  return <Modal title={invitation && answer ? `“${answer.name}” is shared` : 'Share a project'} onClose={answer ? () => onShared(answer, false) : onClose} footer={footer}>
    <form onSubmit={(e) => { e.preventDefault(); if (step === 'choose' && localProjectId && nameOk && !busy) void look(); else if (step === 'preview' && !busy) void share(); }}>
      {invitation ? <InviteBody form={AUTO_INVITE} connection={undefined} answer={invitation} problem={null} onForm={() => undefined} />
        : <ShareBody step={step} projects={projects} localProjectId={localProjectId} name={name} preview={preview} answer={answer} problem={problem} onPick={(id) => { setLocal(id); setPreview(null); }} onName={(n) => { setName(n); setPreview(null); }} />}
      <button type="submit" hidden aria-hidden tabIndex={-1} />
    </form>
  </Modal>;
}

// ---------------------------------------------------------------- invite

export interface InviteBodyProps {
  form: InviteForm;
  connection: CollabConnectionView | undefined;
  answer: CollabInvitationAnswer | null;
  problem: Refusal | null;
  onForm: (f: InviteForm) => void;
}

export function InviteBody({ form, connection, answer, problem, onForm }: InviteBodyProps) {
  const lid = useId();
  if (answer) {
    return <div className="shp-form shp-once" role="status" aria-live="polite">
      {answer.inviteCode ? <>
        <p><b>Send this invite code to the person you invite.</b> They paste it into Join in their Lattice Aspect and join with nothing to set up. It is shown this once.</p>
        <div className="field">
          <label className="label" htmlFor={`${lid}-code`}>Invite code</label>
          <div className="tl-row"><output id={`${lid}-code`} className="shp-invite-code">{answer.inviteCode}</output><CopyButton text={answer.inviteCode} label="Copy code" /></div>
          <p className="faint tiny">It holds where to reach this PC and a secret. Their app gets the rest from this PC once both sides have checked the secret.</p>
        </div>
        {answer.inviteCodeLocal ? <div className="field">
          <label className="label" htmlFor={`${lid}-local`}>If they are on the same network as you</label>
          <div className="tl-row"><output id={`${lid}-local`} className="shp-invite-code">{answer.inviteCodeLocal}</output><CopyButton text={answer.inviteCodeLocal} label="Copy" /></div>
          <p className="faint tiny">A longer code that also holds this PC’s address on your network, for when your router does not let a device inside reach your public address.</p>
        </div> : null}
        <div className="field">
          <label className="label" htmlFor={`${lid}-link`}>Or send a link</label>
          <div className="tl-row"><input id={`${lid}-link`} className="input grow shp-link" readOnly value={answer.link} /><CopyButton text={answer.link} label="Copy link" /></div>
        </div>
      </> : <>
        <p><b>Send this link to the person you invite.</b> They open it in Lattice Aspect (or paste it into Join) and join with nothing to set up. It is shown this once.</p>
        <div className="field">
          <label className="label" htmlFor={`${lid}-link`}>Link</label>
          <div className="tl-row"><input id={`${lid}-link`} className="input grow shp-link" readOnly value={answer.link} /><CopyButton text={answer.link} label="Copy link" /></div>
        </div>
      </>}
      <h4>Comparison code</h4>
      <CodeDisplay code={answer.code} label="Comparison code" />
      <p>Read this code to the other person over another channel (a call or in person). Their Lattice Aspect shows the same code when the invitation is genuine.</p>
      <dl className="sy-dl">
        <dt>Role</dt><dd>{ROLE_LABEL[answer.role]}</dd>
        <dt>Expires</dt><dd>{whenWords(answer.expiresAt)} ({new Date(answer.expiresAt).toLocaleString()})</dd>
      </dl>
      {answer.route === 'relay' ? <p className="faint">They reach this PC through the relay, which carries only encrypted traffic.</p> : <ReachNote reach={answer.reach} />}
      <details className="shp-details">
        <summary>The full invitation text</summary>
        <textarea className="textarea shp-invite-text" readOnly rows={4} value={answer.text} onFocus={(e) => e.currentTarget.select()} aria-label="The full invitation text" />
        <p className="faint tiny">Reaches this PC at: {answer.reachableAt.join(', ') || 'no address'}.</p>
      </details>
    </div>;
  }
  const relay = relayReady(connection);
  const interfaces = (connection?.interfaces ?? []).map((a) => ({ a, w: addressWords(a) }));
  const chosen = form.route.kind === 'lan' ? form.route.addresses : [];
  const setAddress = (address: string, on: boolean) => onForm({ ...form, route: { kind: 'lan', addresses: on ? [...chosen, address] : chosen.filter((x) => x !== address) } });
  return <div className="shp-form">
    <fieldset className="shp-fieldset">
      <legend className="label">Role</legend>
      {INVITE_ROLES.map((r) => <label key={r} className="shp-choice"><input type="radio" name={`${lid}-role`} checked={form.role === r} onChange={() => onForm({ ...form, role: r as CollabInviteRole })} /><span><b>{ROLE_LABEL[r]}</b><span className="faint tiny"> {ROLE_ABOUT[r]}</span></span></label>)}
      <p className="faint tiny">Roles say what a member can do in the project: its room, documents, source and files. From this PC’s folder they get only what the project shares.</p>
    </fieldset>
    <p>{ROUTER_SENTENCE}</p>
    <details className="shp-details" open={form.route.kind !== 'auto'}>
    <summary>Advanced: how they connect</summary>
    <fieldset className="shp-fieldset">
      <legend className="label">How they will connect</legend>
      <label className="shp-choice"><input type="radio" name={`${lid}-route`} checked={form.route.kind === 'auto'} onChange={() => onForm({ ...form, route: { kind: 'auto' } })} /><span><b>Automatically</b><span className="faint tiny"> On this network, and from other networks through your router. Nothing to choose.</span></span></label>
      <label className="shp-choice"><input type="radio" name={`${lid}-route`} checked={form.route.kind === 'lan'} onChange={() => onForm({ ...form, route: { kind: 'lan', addresses: [] } })} /><span><b>Only at addresses I choose</b><span className="faint tiny"> They reach this PC at the addresses you tick. Windows may ask to allow Lattice Aspect through the firewall the first time it listens.</span></span></label>
      {form.route.kind === 'lan' ? (
        <div className="shp-addresses" role="group" aria-label="Addresses of this PC">
          {!connection ? <p className="shp-quiet" role="status">Reading this PC’s addresses…</p> : !interfaces.length ? <p className="faint tiny">This PC has no network address to offer.</p> : interfaces.map(({ a, w }) => (
            <label key={a.address} className={`shp-choice${w.selectable ? '' : ' off'}`}><input type="checkbox" disabled={!w.selectable} checked={chosen.includes(a.address)} onChange={(e) => setAddress(a.address, e.target.checked)} /><span><code>{w.label}</code>{w.note ? <span className="faint tiny"> {w.note}</span> : null}</span></label>
          ))}
        </div>
      ) : null}
      <label className={`shp-choice${relay ? '' : ' off'}`}><input type="radio" name={`${lid}-route`} disabled={!relay} checked={form.route.kind === 'relay'} onChange={() => onForm({ ...form, route: { kind: 'relay' } })} /><span><b>Through the relay</b><span className="faint tiny"> {relay ? 'For someone on another network: the relay forwards the encrypted connection and cannot read it.' : 'Not available: set the relay addresses, the service address and the grant in Connection › Advanced first.'}</span></span></label>
    </fieldset>
    </details>
    <div className="field">
      <label className="label" htmlFor={`${lid}-life`}>Lasts</label>
      <select id={`${lid}-life`} className="input" value={form.lifetimeMinutes} onChange={(e) => onForm({ ...form, lifetimeMinutes: Number(e.target.value) })}>
        {LIFETIMES.map((l) => <option key={l.minutes} value={l.minutes}>{`${l.label}${l.minutes === COLLAB_INVITATION_DEFAULT_MINUTES ? ' (default)' : ''}`}</option>)}
      </select>
      <p className="faint tiny">An invitation works once, and you can cancel it from the project’s detail until it is used.</p>
    </div>
    {problem?.code === 'ALREADY_SHOWN' ? <AlreadyShown /> : <Problem r={problem} />}
  </div>;
}

/** A repeated invite: its text and code were shown once and are never shown again; the dialog offers to cancel it and make a new one. */
export function AlreadyShown() {
  return <div className="shp-preview" role="alert">
    <p><b>This invitation was already shown, and cannot be shown again.</b> Its text and code are given out once and kept nowhere.</p>
    <p className="faint">If they were lost, cancel it and make a new one: the old one then stops working.</p>
  </div>;
}

export function InviteDialog({ projectId, name, connection, onClose }: { projectId: string; name: string; connection: CollabConnectionView | undefined; onClose: () => void }) {
  // package Z2: reached automatically unless the person opens Advanced and chooses otherwise
  const [form, setForm] = useState<InviteForm>({ ...AUTO_INVITE });
  // the invitation lives here only: closing the dialog unmounts it, and nothing else ever holds its text or code
  const [answer, setAnswer] = useState<CollabInvitationAnswer | null>(null);
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef(newRequestKey());
  const problems = inviteProblems(form, connection);
  const make = async () => {
    setBusy(true); setProblem(null);
    try { setAnswer(await makeInvitation(collabApi, projectId, form, key.current)); refreshAfterChange(projectId); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  // ALREADY_SHOWN: the invitation the first press made is cancelled, and the next press is a new request with a new key
  const shown = problem?.code === 'ALREADY_SHOWN' ? problem.invitationId : undefined;
  const cancelAndRemake = async () => {
    if (!shown) return;
    setBusy(true);
    try { await collabApi.cancelInvitation(projectId, shown); key.current = newRequestKey(); setProblem(null); refreshAfterChange(projectId); await make(); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  const footer = <>
    {!answer && problems.length ? <span className="faint tiny shp-foot-note">{problems[0]}</span> : null}
    <span className="grow" />
    {answer ? <button className="btn primary" data-autofocus onClick={onClose}>Done: I have sent it</button> : <>
      <button className="btn ghost" onClick={onClose}>Cancel</button>
      {shown
        ? <button className="btn primary" disabled={busy || problems.length > 0} onClick={() => void cancelAndRemake()}>{busy ? 'Working…' : 'Cancel it and make a new one'}</button>
        : <button className="btn primary" disabled={busy || problems.length > 0} onClick={() => void make()}>{busy ? 'Making it…' : 'Make the invitation'}</button>}
    </>}
  </>;
  return <Modal title={answer ? `Invitation to “${name}”` : `Invite someone to “${name}”`} onClose={onClose} footer={footer}>
    <InviteBody form={form} connection={connection} answer={answer} problem={problem} onForm={setForm} />
  </Modal>;
}

// ---------------------------------------------------------------- join

export type JoinChoice = { kind: 'new'; name: string; folder: string } | { kind: 'attach'; localProjectId: string };

export interface JoinBodyProps {
  step: 'paste' | 'preview' | 'joining';
  text: string;
  preview: CollabJoinPreview | null;
  choice: JoinChoice;
  projects: ReadonlyArray<{ id: string; name: string }>;
  problem: Refusal | null;
  fromLink: boolean;
  joined: ReactNode;
  onText: (t: string) => void;
  onChoice: (c: JoinChoice) => void;
  onBrowse?: () => void;
}

export function JoinBody({ step, text, preview, choice, projects, problem, fromLink, joined, onText, onChoice, onBrowse }: JoinBodyProps) {
  const id = useId();
  if (step === 'joining') return <>{joined}</>;
  if (step === 'paste' || !preview) {
    return <div className="shp-form">
      {fromLink ? <p className="faint">A join link opened Lattice Aspect with this invitation. Nothing has been joined yet. Look at it first.</p> : <p className="faint">Paste the link someone sent you, or type their invite code. Looking at it connects to nothing and keeps nothing.</p>}
      <div className="field">
        <label className="label" htmlFor={`${id}-text`}>Invitation link or code</label>
        <textarea id={`${id}-text`} className="textarea shp-invite-text" rows={4} value={text} onChange={(e) => onText(e.target.value)} spellCheck={false} autoComplete="off" placeholder="lattice-aspect://join/… or the code in groups of four" />
      </div>
      {problem?.code === 'RECONNECT_LINK' ? <div className="shp-preview" role="status"><p><b>This is a reconnect link from a project’s host.</b> It tells this PC where the host is now, for a project you are already in. Choose Reconnect.</p></div>
        : problem ? <p className="sy-bad shp-problem" role="alert">{joinRefusalWords(problem)}</p> : null}
    </div>;
  }
  return <div className="shp-form">
    <section className="shp-preview" aria-label="The invitation">
      <h4>{preview.name ?? 'A shared project'}</h4>
      <dl className="sy-dl">
        <dt>Invited by</dt><dd><IdChip id={preview.inviter.personId} kind="person" /> on <IdChip id={preview.inviter.deviceId} kind="device" /></dd>
        <dt>Host</dt><dd><IdChip id={preview.hostDeviceId} kind="device" /></dd>
        <dt>Your role</dt><dd>{ROLE_LABEL[preview.role]}: {ROLE_ABOUT[preview.role]}</dd>
        <dt>Expires</dt><dd>{whenWords(preview.expiresAt)}</dd>
        <dt>Reaches the host</dt><dd>{[preview.routes.addresses ? `${preview.hostAddresses.some((a) => a.kind === 'public') ? 'on this network or across the internet' : 'on a nearby network'} (${preview.routes.addresses} address${preview.routes.addresses === 1 ? '' : 'es'}), by itself` : '', preview.routes.relay ? 'through the relay' : ''].filter(Boolean).join(', or ') || 'No route given'}</dd>
      </dl>
      {preview.hostAddresses.length ? <>
        <h4>The host’s addresses</h4>
        <ul className="shp-hostaddrs" aria-label="The host’s addresses, as the invitation names them">
          {preview.hostAddresses.map((a) => <li key={a.address} className={a.kind === 'loopback' ? 'warn' : undefined}><code>{a.address}</code><span className={a.kind === 'loopback' ? 'sy-warn tiny' : 'faint tiny'}>{HOST_ADDRESS_WORDS[a.kind]}</span></li>)}
        </ul>
      </> : null}
      <h4>Compare this code</h4>
      <CodeDisplay code={preview.code} label="Comparison code" />
      <p>Ask the person who invited you to read their code out over another channel. Join only if the two codes are the same.</p>
      {preview.alreadyHeld ? <p className="sy-warn">This PC already {preview.alreadyHeld === 'host' ? 'hosts' : 'holds'} this project.</p> : null}
      {preview.identity !== 'ready' ? <p className="sy-warn">Your identity is not ready ({preview.identity}): set it up in Identity before joining.</p> : null}
      <ul>{preview.what.map((w) => <li key={w}>{w}</li>)}</ul>
    </section>
    <DestinationFields choice={choice} projects={projects} defaultName={preview.name ?? ''} onChoice={onChoice} {...(onBrowse ? { onBrowse } : {})} />
    {problem ? <p className="sy-bad shp-problem" role="alert">{joinRefusalWords(problem)}{nextStep(problem.code) && joinRefusalWords(problem) === problem.message ? ` ${nextStep(problem.code)}` : ''}</p> : null}
  </div>;
}

/** Where a shared project's local copy goes on this PC: a new local project in a folder, or one the person has (join and attach). */
export function DestinationFields({ choice, projects, defaultName, onChoice, onBrowse }: { choice: JoinChoice; projects: ReadonlyArray<{ id: string; name: string }>; defaultName: string; onChoice: (c: JoinChoice) => void; onBrowse?: () => void }) {
  const id = useId();
  const dest = joinDestination(choice), nameCheck = choice.kind === 'new' && choice.name ? checkName(choice.name) : null;
  return <fieldset className="shp-fieldset">
    <legend className="label">Where the local copy goes on this PC</legend>
    <label className="shp-choice"><input type="radio" name={`${id}-dest`} checked={choice.kind === 'new'} onChange={() => onChoice({ kind: 'new', name: defaultName, folder: '' })} /><span><b>A new local project</b><span className="faint tiny"> In a folder you name. If it doesn’t exist yet, it’s made empty.</span></span></label>
    {choice.kind === 'new' ? <div className="shp-sub">
      <div className="field"><label className="label" htmlFor={`${id}-name`}>Name</label><input id={`${id}-name`} className="input" value={choice.name} onChange={(e) => onChoice({ ...choice, name: e.target.value })} aria-describedby={`${id}-name-check`} />{nameCheck && !nameCheck.ok ? <p id={`${id}-name-check`} className="tiny sy-warn" aria-live="polite">{nameCheck.message}</p> : <p id={`${id}-name-check`} className="tiny faint">The name of the local project on this PC.</p>}</div>
      <div className="field"><label className="label" htmlFor={`${id}-folder`}>Folder</label><div className="tl-row"><input id={`${id}-folder`} className="input grow" value={choice.folder} onChange={(e) => onChoice({ ...choice, folder: e.target.value })} placeholder="The full path of the folder for the local copy" />{onBrowse ? <button type="button" className="btn sm" onClick={onBrowse}>Browse…</button> : <BrowsePath initialPath={choice.folder} onPick={folder => onChoice({ ...choice, folder })} />}</div></div>
    </div> : null}
    <label className={`shp-choice${projects.length ? '' : ' off'}`}><input type="radio" name={`${id}-dest`} disabled={!projects.length} checked={choice.kind === 'attach'} onChange={() => onChoice({ kind: 'attach', localProjectId: '' })} /><span><b>Attach to a local project I have</b><span className="faint tiny"> {projects.length ? 'Nothing in its folder is changed.' : 'You have no local projects.'}</span></span></label>
    {choice.kind === 'attach' ? <div className="shp-sub field"><label className="label" htmlFor={`${id}-attach`}>Local project</label><select id={`${id}-attach`} className="input" value={choice.localProjectId} onChange={(e) => onChoice({ kind: 'attach', localProjectId: e.target.value })}><option value="">Choose a project…</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div> : null}
    {!dest ? <p className="faint tiny">Choose where the copy goes.</p> : null}
  </fieldset>;
}

/** Attaches a shared project this PC holds that no local project carries (a join whose local side did not finish). */
export function AttachDialog({ projectId, name, projects, onClose }: { projectId: string; name: string; projects: ReadonlyArray<{ id: string; name: string }>; onClose: () => void }) {
  const [choice, setChoice] = useState<JoinChoice>({ kind: 'new', name, folder: '' });
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const dest = joinDestination(choice);
  const browse = desktop.bridge?.files?.chooseFolder ? () => void desktop.bridge!.files!.chooseFolder!().then((r) => { if (r && 'path' in r && r.path && choice.kind === 'new') setChoice({ ...choice, folder: r.path }); }) : undefined;
  const attach = async () => {
    if (!dest) return;
    setBusy(true); setProblem(null);
    try { await collabApi.attach(projectId, dest); refreshAfterChange(projectId); onClose(); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  return <Modal title={`Attach “${name}” to a local project`} onClose={onClose} footer={<><span className="grow" /><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !dest} onClick={() => void attach()}>{busy ? 'Attaching…' : 'Attach it'}</button></>}>
    <form className="shp-form" onSubmit={(e) => { e.preventDefault(); if (dest && !busy) void attach(); }}>
      <p className="faint">The shared project stays where it is. This only links it to a local project on this PC. Nothing in the folder is changed or run.</p>
      <DestinationFields choice={choice} projects={projects} defaultName={name} onChoice={setChoice} {...(browse ? { onBrowse: browse } : {})} />
      <Problem r={problem} />
      <button type="submit" hidden aria-hidden tabIndex={-1} />
    </form>
  </Modal>;
}

/** The join's states as they arrive, read from the project's detail (the live stream reads it again on each change). */
export function JoinProgress({ projectId, notes, onLeave, onRetry, onOpen, busy }: { projectId: string; notes: readonly string[]; onLeave: () => void; onRetry: () => void; onOpen: () => void; busy: boolean }) {
  const { data, error } = useShared(detailQuery(projectId));
  const w = data ? projectWords(data) : null;
  return <div className="shp-form">
    {notes.map((n) => <p key={n}>{n}</p>)}
    <p role="status" aria-live="polite">{w ? <><StateTag tone={w.tone} label={w.label} />{w.next ? <span> {w.next}</span> : null}</> : error ? `Couldn’t check how the join is going: ${error}` : 'Starting the join…'}</p>
    {data?.lastError ? <p className="shp-error">{data.lastError.message}</p> : null}
    <div className="tl-row">
      {w?.actions.includes('retry') ? <button className="btn sm" disabled={busy} onClick={onRetry}>Try again</button> : null}
      {w && w.tone !== 'ok' ? <button className="btn sm ghost" disabled={busy} onClick={onLeave}>Leave</button> : null}
      <button className="btn sm" onClick={onOpen}>Show its detail</button>
    </div>
  </div>;
}

export function JoinDialog({ initialText, fromLink, projects, onClose, onOpenProject }: { initialText?: string; fromLink: boolean; projects: ReadonlyArray<{ id: string; name: string }>; onClose: () => void; onOpenProject: (projectId: string) => void }) {
  // the pasted text lives here while the dialog is open, and is let go once the join has started
  const [text, setText] = useState(initialText ?? '');
  const [preview, setPreview] = useState<CollabJoinPreview | null>(null);
  const [choice, setChoice] = useState<JoinChoice>({ kind: 'new', name: '', folder: '' });
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const [joinedId, setJoinedId] = useState<string | null>(null);
  // what the join's answer had to say beyond its state: already done before the engine stopped, drafts kept from a re-join
  const [joinNotes, setJoinNotes] = useState<string[]>([]);
  const key = useRef(newRequestKey());
  const look = async () => {
    setBusy(true); setProblem(null);
    try { const p = await previewJoin(collabApi, text); setPreview(p); setChoice({ kind: 'new', name: p.name ?? '', folder: '' }); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  // a link's invitation is looked at once, as if pasted: still nothing is joined until the person presses Join
  const looked = useRef(false);
  useEffect(() => { if (initialText && !looked.current) { looked.current = true; void look(); } }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const dest = joinDestination(choice);
  const join = async () => {
    if (!dest) return;
    setBusy(true); setProblem(null);
    try { const a = await collabApi.join(text.trim(), dest, key.current); setText(''); setJoinNotes(afterJoin(a)); setJoinedId(a.projectId); refreshAfterChange(a.projectId); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  const act = async (work: () => Promise<unknown>) => { setBusy(true); try { await work(); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); if (joinedId) refreshAfterChange(joinedId); } };
  // package Z2: a host's reconnect link: this PC tries its host where the link says, then shows where that stands
  const reconnectId = problem?.code === 'RECONNECT_LINK' ? problem.projectId ?? null : null;
  const reconnect = async () => {
    setBusy(true); setProblem(null);
    try { const a = await collabApi.reconnect(text.trim()); setText(''); setJoinNotes(['Trying the host at the address its reconnect link gives.']); setJoinedId(a.projectId); refreshAfterChange(a.projectId); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  const browse = desktop.bridge?.files?.chooseFolder ? () => void desktop.bridge!.files!.chooseFolder!().then((r) => { if (r && 'path' in r && r.path && choice.kind === 'new') setChoice({ ...choice, folder: r.path }); }) : undefined;
  const step = joinedId ? 'joining' : preview ? 'preview' : 'paste';
  const footer = <>
    <span className="grow" />
    {step === 'joining' ? <button className="btn primary" data-autofocus onClick={onClose}>Close</button> : <>
      <button className="btn ghost" onClick={onClose}>Cancel</button>
      {step === 'preview' ? <button className="btn ghost" disabled={busy} onClick={() => { setPreview(null); setProblem(null); }}>Back</button> : null}
      {step === 'paste' && reconnectId
        ? <button className="btn primary" disabled={busy} onClick={() => void reconnect()}>{busy ? 'Reconnecting…' : 'Reconnect'}</button>
        : step === 'paste'
        ? <button className="btn primary" disabled={busy || !text.trim()} onClick={() => void look()}>{busy ? 'Looking…' : 'Look at the invitation'}</button>
        : <button className="btn primary" disabled={busy || !dest || preview?.identity !== 'ready' || !!preview?.alreadyHeld} onClick={() => void join()}>{busy ? 'Joining…' : 'Join'}</button>}
    </>}
  </>;
  return <Modal title={step === 'joining' ? 'Joining' : 'Join a shared project'} onClose={onClose} footer={footer}>
    <form onSubmit={(e) => { e.preventDefault(); if (busy) return; if (step === 'paste' && text.trim()) void look(); else if (step === 'preview' && dest) void join(); }}>
      <JoinBody step={step} text={text} preview={preview} choice={choice} projects={projects} problem={problem} fromLink={fromLink} onText={setText} onChoice={setChoice} {...(browse ? { onBrowse: browse } : {})}
        joined={joinedId ? <JoinProgress projectId={joinedId} notes={joinNotes} busy={busy} onLeave={() => void act(() => collabApi.leave(joinedId))} onRetry={() => void act(() => collabApi.retry(joinedId))} onOpen={() => { onOpenProject(joinedId); onClose(); }} /> : null} />
      <button type="submit" hidden aria-hidden tabIndex={-1} />
    </form>
  </Modal>;
}

// ---------------------------------------------------------------- the floor

export function FloorBody({ project, preview, problem, loading }: { project: CollabProjectDetail; preview: IdentityFloorPreview | null; problem: Refusal | null; loading: boolean }) {
  const floor = project.floor;
  return <div className="shp-form">
    <p>The host of “{projectName(project)}” knows a restore of your identity newer than this device’s authorisation, so it does not let this device in. Raising your identity above that restore lets this device in again.</p>
    {floor && !floor.verified ? <p className="sy-warn">{floor.problem ?? 'This PC cannot check this itself: it does not hold your person key.'} Do this from the copy of Lattice Aspect that holds your identity.</p> : null}
    {loading ? <p className="shp-quiet" role="status">Looking at what raising it would do…</p> : null}
    {preview ? (preview.satisfied ? <p role="status">Your identity is already above this restore: nothing needs raising. Try again to reconnect.</p> : (
      <section className="shp-preview" aria-label="What raising does">
        <h4>Devices that will lose access</h4>
        {preview.voided.length ? <ul>{voidedNames(preview).map((n) => <li key={n}>{n}</li>)}</ul> : <p>No other device loses access.</p>}
        <p className="faint">Those devices stop working for your identity until you authorise them again. This PC keeps working and the project tries again.</p>
      </section>
    )) : null}
    <Problem r={problem} />
  </div>;
}

export function FloorDialog({ project, onClose }: { project: CollabProjectDetail; onClose: () => void }) {
  const [preview, setPreview] = useState<IdentityFloorPreview | null>(null);
  const [problem, setProblem] = useState<Refusal | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const statement = project.floor?.statement;
  useEffect(() => {
    if (!statement) { setLoading(false); return; }
    let live = true;
    previewFloor(collabApi, statement).then((p) => { if (live) setPreview(p); }, (e) => { if (live) setProblem(refusalOf(e)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [statement]);
  const confirm = async () => {
    if (!statement || !preview) return;
    setBusy(true); setProblem(null);
    try { await raiseFloor(collabApi, project.projectId, statement, preview); refreshAfterChange(project.projectId); onClose(); } catch (e) { setProblem(refusalOf(e)); } finally { setBusy(false); }
  };
  const footer = <>
    <span className="grow" />
    <button className="btn ghost" onClick={onClose}>Cancel</button>
    <button className="btn primary" disabled={busy || !preview} onClick={() => void confirm()}>{busy ? 'Working…' : preview?.satisfied ? 'Try again' : preview?.voided.length ? `Raise it: ${preview.voided.length} device${preview.voided.length === 1 ? '' : 's'} lose access` : 'Raise it and try again'}</button>
  </>;
  return <Modal title="Raise your identity" onClose={onClose} footer={footer}><FloorBody project={project} preview={preview} problem={problem} loading={loading} /></Modal>;
}
