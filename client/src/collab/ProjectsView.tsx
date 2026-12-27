import { useId, type ReactNode } from 'react';
import { ArrowLeft, CircleAlert, KeyRound, Link2, Plus, RefreshCw, Users } from 'lucide-react';
import { ROLE_LABEL } from '@shared/collab/access';
import type { CollabDeviceView, CollabPersonView, CollabProjectDetail, CollabProjectsAnswer, CollabProjectSummary } from '@shared/collab/api';
import { EmptyState } from '../components/ui';
import { AgentMark } from '../teams/identity';
import { ReconnectLinkButton } from './ReconnectLink';
import {
  CHOSEN_MARK, INVITATION_STATE_WORDS, NAMES_NOTE, NO_NAMES_NOTE, PRESENCE_WORDS, engineWords, hostingRoute, idSlot, labelHints, nextStep, projectWords, shortId, whenWords,
  type StateAction, type Tone,
} from './words';

/**
 * The Shared projects list and one project's detail (package 3A), drawn from the service's answers. Pure: everything a
 * person can do comes in as a callback, so these render the same in the panel and in the tests. A member is shown by the
 * name that person chose, marked as theirs, always beside their short id (two people can choose the same name); where the
 * engine has not listed members, people and devices show by short id alone.
 */

export const toneClass: Record<Tone, string> = { ok: 'shp-tone ok', busy: 'shp-tone busy', warn: 'shp-tone warn', bad: 'shp-tone bad', idle: 'shp-tone idle' };

export function StateTag({ tone, label }: { tone: Tone; label: string }) {
  // the word always carries the meaning; the dot only repeats it
  return <span className={toneClass[tone]}><i aria-hidden />{label}</span>;
}

/** A person or device by its short id, its mark beside it (never the colour alone). */
export function IdChip({ id, kind, extra }: { id: string | null; kind: 'person' | 'device'; extra?: string }) {
  const s = shortId(id);
  return <span className="shp-id" title={id ?? undefined}><AgentMark slot={idSlot(id)} label={`${kind === 'person' ? 'Person' : 'Device'} ${s}`} /><code>{s}</code>{extra ? <span className="faint"> · {extra}</span> : null}</span>;
}

/**
 * A member by the name they chose: the name, a quiet mark that it is theirs, the hints the service put beside it, and the
 * short id, always together. The name decides nothing: it is only shown.
 */
export function PersonName({ person }: { person: Pick<CollabPersonView, 'personId' | 'label' | 'labelHint' | 'you'> }) {
  const hints = labelHints(person.labelHint);
  return <span className="shp-name">
    {person.label ? <b>{person.label}</b> : <span className="faint">No name given</span>}
    {person.label ? <span className="shp-chosen" title="The name this person chose for themselves. It is not checked.">{person.you ? `you ${CHOSEN_MARK}` : CHOSEN_MARK}</span> : null}
    {hints.map((h) => <span key={h} className="shp-hint">{h}</span>)}
    <IdChip id={person.personId} kind="person" {...(person.you ? { extra: 'you' } : {})} />
  </span>;
}

export const roleWords = (p: Pick<CollabProjectSummary, 'role' | 'memberRole'>) => `${p.memberRole ? ROLE_LABEL[p.memberRole] : 'Member'}${p.role === 'host' ? ' · this PC hosts' : ''}`;
const projectName = (p: Pick<CollabProjectSummary, 'name' | 'localName' | 'projectId'>) => p.name ?? p.localName ?? `Project ${shortId(p.projectId)}`;
export { projectName };

const NEEDS: Record<NonNullable<CollabProjectSummary['needsYou']>, string> = {
  'floor-too-low': 'Needs you: raise your identity',
  'access-removed': 'Your access was removed',
  'delegation-refused': 'Needs you: authorise this device again',
  identity: 'Needs you: set up or unlock your identity',
};

/** The things a project waits on from the person, in words (empty when none). */
export function pendingWords(p: CollabProjectSummary): string[] {
  const out: string[] = [];
  // an ended project already says why (its state and reason): access removed is not repeated as something waiting
  if (p.needsYou && !(p.ended && p.needsYou === 'access-removed')) out.push(NEEDS[p.needsYou]);
  if (p.pending.commands) out.push(`${p.pending.commands} change${p.pending.commands === 1 ? '' : 's'} not yet accepted by the host`);
  if (p.pending.drafts) out.push(`${p.pending.drafts} change${p.pending.drafts === 1 ? '' : 's'} the host refused, kept as draft${p.pending.drafts === 1 ? '' : 's'}`);
  if (p.openInvitations) out.push(`${p.openInvitations} open invitation${p.openInvitations === 1 ? '' : 's'}`);
  return out;
}

export interface ListProps {
  answer?: CollabProjectsAnswer;
  error?: string;
  onOpen: (projectId: string) => void;
  onShare: () => void;
  onJoin: () => void;
  onIdentity: () => void;
  onReload: () => void;
  onUnlock?: () => void;
}

/** The identity gate's banner above the list, when the identity needs the person before sharing or joining. */
function IdentityBanner({ gate, onIdentity, onUnlock }: { gate: CollabProjectsAnswer['identity']; onIdentity: () => void; onUnlock?: () => void }) {
  if (gate === 'ready') return null;
  const text = {
    none: 'Set up your identity before you share or join a project.',
    pending: 'This device is waiting to be authorised from your other copy of Lattice Aspect.',
    unreadable: 'Your identity cannot be read on this PC. Open Identity to restore it or start again.',
    locked: 'Your identity is locked: Lattice Aspect does not share, join or reconnect until you unlock it.',
    busy: 'Your identity couldn’t be read just now. Nothing was changed. The app tries again in a moment.',
  }[gate];
  return <div className="shp-banner" role="status"><KeyRound size={14} aria-hidden /><span className="grow">{text}</span>
    {gate === 'locked' && onUnlock ? <button className="btn sm" onClick={onUnlock}>Unlock</button> : gate !== 'busy' ? <button className="btn sm" onClick={onIdentity}>Open Identity</button> : null}
  </div>;
}

export function ProjectList({ answer, error, onOpen, onShare, onJoin, onIdentity, onReload, onUnlock }: ListProps) {
  if (!answer) {
    if (!error) return <p className="shp-quiet" role="status">Reading shared projects…</p>;
    return <div className="shp-sec" role="alert"><p className="sy-bad"><CircleAlert size={13} aria-hidden /> Shared projects could not be read: {error}</p><p className="faint tiny">Nothing was changed. Read again, or open Connection › Diagnostics if it keeps failing.</p><div className="tl-row"><button className="btn sm" onClick={onReload}><RefreshCw size={12} aria-hidden /> Read again</button></div></div>;
  }
  const engine = engineWords(answer.engine.state, answer.engine.reason);
  return <>
    {error ? <p className="shp-stale" role="status">Showing what was read last. The newest read failed ({error}). The app keeps trying.</p> : null}
    {engine ? <div className="shp-banner" role="status"><CircleAlert size={14} aria-hidden /><span className="grow">{engine}</span></div> : null}
    <IdentityBanner gate={answer.identity} onIdentity={onIdentity} {...(onUnlock ? { onUnlock } : {})} />
    {answer.lastError ? <p className="shp-error" role="status">Last problem: {answer.lastError.message}{nextStep(answer.lastError.code) ? ` ${nextStep(answer.lastError.code)}` : ''}</p> : null}
    {answer.projects.length ? (
      <ul className="shp-list" aria-label="Shared projects">
        {answer.projects.map((p) => <ProjectRow key={p.projectId} p={p} onOpen={onOpen} />)}
      </ul>
    ) : (
      <EmptyState title="No shared projects yet" action={<div className="tl-row shp-empty-actions"><button className="btn sm primary" onClick={onShare}><Plus size={12} aria-hidden /> Share a project…</button><button className="btn sm" onClick={onJoin}><Link2 size={12} aria-hidden /> Paste invitation…</button></div>}>
        Share one of your projects with someone on this network or through a relay, or paste an invitation someone sent you. This PC isn’t open to the network until you share a project and invite someone, or join one.
      </EmptyState>
    )}
  </>;
}

function ProjectRow({ p, onOpen }: { p: CollabProjectSummary; onOpen: (id: string) => void }) {
  const w = projectWords(p), name = projectName(p), pending = pendingWords(p), route = p.role === 'host' ? hostingRoute(p) : null;
  return <li>
    <button className="shp-row" onClick={() => onOpen(p.projectId)} aria-label={`${name}: ${w.label}. Open its detail.`}>
      <span className="shp-row-head"><b>{name}</b><span className="grow" /><StateTag tone={w.tone} label={w.label} /></span>
      <span className="shp-row-meta">
        <span>{roleWords(p)}</span>
        {p.role === 'replica' && p.hostDeviceId ? <span>Host <IdChip id={p.hostDeviceId} kind="device" /></span> : null}
        <span><Users size={11} aria-hidden /> {`${p.members} member${p.members === 1 ? '' : 's'}`}</span>
        {route ? <span>{route}</span> : null}
      </span>
      {pending.length ? <span className="shp-row-pending">{pending.join(' · ')}</span> : null}
      {p.ended && p.endedReason ? <span className="shp-row-error">{p.endedReason}</span> : p.lastError ? <span className="shp-row-error">{p.lastError.message}</span> : null}
    </button>
  </li>;
}

// ---------------------------------------------------------------- one project

/** What in a project a notification was about, pointed at in the detail. */
export type DetailFocus = { invitationId: string } | { personId: string };

export interface DetailProps {
  summary?: CollabProjectSummary;
  detail?: CollabProjectDetail;
  /** Members from pages read after the detail's first one (Show more members). */
  morePeople?: readonly CollabPersonView[];
  /** The next page's start, once more pages were read (else the detail's own `peopleNext`). */
  peopleNext?: string | null;
  peopleBusy?: boolean;
  focus?: DetailFocus | null;
  error?: string;
  busy?: string;
  onBack: () => void;
  onAction: (action: StateAction) => void;
  onInvite: () => void;
  onCancelInvitation: (invitationId: string) => void;
  onReload: () => void;
  onMorePeople?: () => void;
  onAttach?: () => void;
  /** Inside the project's workspace (package 3E), whose header already says the name and state: no header of its own. */
  bare?: boolean;
}

const ACTION_LABEL: Record<StateAction, string> = {
  retry: 'Try again', leave: 'Leave', open: 'Open and sync again', forget: 'Forget…', 'raise-floor': 'Look at raising it…', identity: 'Open Identity', 'join-again': 'Paste a new invitation…',
};
/** What each action does, said beside it (the brief: Leave and Forget each in one sentence). */
export const ACTION_ABOUT: Partial<Record<StateAction, string>> = {
  leave: 'Leave stops syncing on this PC. Your membership and the local copy stay, and Open syncs again.',
  forget: 'Forget removes this PC’s copy and membership. The local project and its folder stay.',
};
const HOST_LEAVE_ABOUT = 'Stop hosting closes the project on this PC: members cannot sync until you open it again. Membership and the local copy stay.';
const HOST_FORGET_ABOUT = 'Forget removes this PC’s copy. While other people are members it is refused: this PC is their only host. Move hosting to another member’s device first (Hosting), or delete the project for everyone (Administration).';

const PERSON_STATUS: Record<CollabPersonView['status'], string | null> = { active: null, left: 'Left the project', removed: 'Removed' };

function devicesByPerson(devices: readonly CollabDeviceView[]): Array<{ personId: string | null; devices: CollabDeviceView[] }> {
  const groups = new Map<string, { personId: string | null; devices: CollabDeviceView[] }>();
  for (const d of devices) {
    const k = d.personId ?? '';
    const g = groups.get(k) ?? { personId: d.personId, devices: [] };
    g.devices.push(d);
    groups.set(k, g);
  }
  return [...groups.values()].sort((a, b) => Number(b.devices.some((d) => d.thisDevice)) - Number(a.devices.some((d) => d.thisDevice)));
}

/** Members from the detail's first page and any pages read after it, each person once. */
export function allPeople(detail: CollabProjectDetail | undefined, more: readonly CollabPersonView[] = []): CollabPersonView[] | null {
  if (!detail?.people) return null;
  const seen = new Set<string>();
  return [...detail.people, ...more].filter((p) => (seen.has(p.personId) ? false : (seen.add(p.personId), true)));
}

const scrollTo = (el: HTMLElement | null) => { el?.scrollIntoView?.({ block: 'nearest' }); };

function Members({ detail, morePeople, peopleNext, peopleBusy, focus, onMorePeople }: Pick<DetailProps, 'detail' | 'morePeople' | 'peopleNext' | 'peopleBusy' | 'focus' | 'onMorePeople'>) {
  if (!detail) return <p className="shp-quiet" role="status">Reading members…</p>;
  const people = allPeople(detail, morePeople);
  if (!people) {
    // an engine that has not listed members: devices by person, by short id
    return <>
      <p className="faint tiny">{NO_NAMES_NOTE}</p>
      {detail.devices.length ? <ul className="shp-people">
        {devicesByPerson(detail.devices).map((g) => (
          <li key={g.personId ?? 'unknown'}>
            <div className="shp-person">{g.personId ? <IdChip id={g.personId} kind="person" extra={g.devices.some((d) => d.thisDevice) ? 'you' : undefined} /> : <span className="faint">A person this PC does not know yet</span>}</div>
            <ul className="shp-devices">
              {g.devices.map((d) => <li key={d.deviceId}><IdChip id={d.deviceId} kind="device" extra={d.thisDevice ? 'this PC' : undefined} /><span className="grow" /><StateTag tone={d.thisDevice || d.connection === 'connected' ? 'ok' : 'idle'} label={d.thisDevice ? 'This PC' : `${PRESENCE_WORDS[d.connection]}${d.connection === 'connected' && d.route ? (d.route === 'relay' ? ' through the relay' : ' directly') : ''}`} /></li>)}
            </ul>
          </li>
        ))}
      </ul> : <p className="faint tiny">No other device has connected yet.</p>}
    </>;
  }
  const next = peopleNext === undefined ? detail.peopleNext : peopleNext;
  const focusPerson = focus && 'personId' in focus ? focus.personId : null;
  return <>
    <p className="faint tiny">{NAMES_NOTE}</p>
    {people.length ? <ul className="shp-people">
      {people.map((p) => {
        const focused = p.personId === focusPerson, status = PERSON_STATUS[p.status];
        return <li key={p.personId} className={focused ? 'focus' : undefined} aria-current={focused ? 'true' : undefined} ref={focused ? scrollTo : undefined}>
          <div className="shp-person"><PersonName person={p} /><span className="grow" /><span className="shp-role">{ROLE_LABEL[p.role]}</span>{status ? <StateTag tone="idle" label={status} /> : null}</div>
          {p.devices.length ? <ul className="shp-devices">
            {p.devices.map((d) => <li key={d.deviceId}><IdChip id={d.deviceId} kind="device" extra={d.thisDevice ? 'this PC' : undefined} /><span className="grow" /><StateTag tone={d.thisDevice || d.connection === 'connected' ? 'ok' : 'idle'} label={d.thisDevice ? 'This PC' : PRESENCE_WORDS[d.connection]} /></li>)}
          </ul> : <p className="faint tiny shp-nodev">No device of theirs seen yet.</p>}
        </li>;
      })}
    </ul> : <p className="faint tiny">No members are listed for you yet.</p>}
    {next && onMorePeople ? <div className="tl-row"><button className="btn sm" disabled={peopleBusy} onClick={onMorePeople}>{peopleBusy ? 'Reading…' : `Show more members (${people.length} of ${detail.members} shown)`}</button></div> : null}
  </>;
}

export function ProjectDetail({ summary, detail, morePeople, peopleNext, peopleBusy, focus, error, busy, onBack, onAction, onInvite, onCancelInvitation, onReload, onMorePeople, onAttach, bare }: DetailProps) {
  const p = detail ?? summary;
  const uid = useId();
  const back = <button className="btn sm ghost shp-back" onClick={onBack}><ArrowLeft size={12} aria-hidden /> All shared projects</button>;
  if (!p) {
    return <div className="shp-sec">{back}{error ? <div role="alert"><p className="sy-bad"><CircleAlert size={13} aria-hidden /> This shared project could not be read: {error}</p><p className="faint tiny">It may have been forgotten. Go back to the list, or read again.</p><div className="tl-row"><button className="btn sm" onClick={onReload}>Read again</button></div></div> : <p className="shp-quiet" role="status">Reading the project…</p>}</div>;
  }
  const w = projectWords(p), name = projectName(p), host = p.role === 'host';
  // Leave is offered while it syncs; Forget is always offered for a copy this PC holds (the service refuses what it must,
  // such as a hosted project others are members of, and the page says why). An ended project offers Forget alone.
  const offered: StateAction[] = [...w.actions];
  if (!p.ended && p.open && !offered.includes('leave')) offered.push('leave');
  if (!offered.includes('forget')) offered.push('forget');
  const label = (a: StateAction) => (a === 'leave' && host ? 'Stop hosting' : ACTION_LABEL[a]);
  const about = (a: StateAction) => (a === 'leave' && host ? HOST_LEAVE_ABOUT : a === 'forget' && host ? HOST_FORGET_ABOUT : ACTION_ABOUT[a]);
  const focusInvitation = focus && 'invitationId' in focus ? focus.invitationId : null;
  const pending = pendingWords(p);
  return <div className="shp-detail">
    {bare ? null : <header className="shp-detail-head">
      {back}
      <h3 className="shp-title">{name}</h3>
      <p className="shp-state" role="status" aria-live="polite"><StateTag tone={w.tone} label={w.label} />{host && !p.ended && hostingRoute(p) ? <span className="faint"> · {hostingRoute(p)}</span> : null}</p>
    </header>}
    <div className="shp-cols">
      <div className="shp-col">
        <section className="shp-card" aria-label={`${name}: where it stands`}>
          <h4>Where it stands</h4>
          {w.next ? <p className="shp-next">{w.next}</p> : null}
          {p.state === 'synchronising' ? <p className="faint tiny">Lattice Aspect does not report how far along it is yet.</p> : null}
          {p.lastError && !p.ended ? <p className="shp-error" role="status">Last problem: {p.lastError.message}{nextStep(p.lastError.code) ? ` ${nextStep(p.lastError.code)}` : ''}</p> : null}
          {error ? <p className="shp-stale" role="status">Showing what was read last: {error}</p> : null}
          <div className="tl-row shp-actions">
            {offered.map((a) => <button key={a} className={`btn sm${a === 'raise-floor' || a === 'retry' ? ' primary' : a === 'forget' && !p.ended ? ' ghost' : ''}`} disabled={!!busy} onClick={() => onAction(a)} aria-describedby={about(a) ? `${uid}-about-${a}` : undefined}>{busy === a ? 'Working…' : label(a)}</button>)}
            {host && !p.ended ? <button className="btn sm primary" disabled={!!busy} onClick={onInvite}>Invite someone…</button> : null}
            {host && !p.ended ? <ReconnectLinkButton projectId={p.projectId} disabled={!!busy} /> : null}
          </div>
          {offered.filter((a) => about(a)).map((a) => <p key={a} id={`${uid}-about-${a}`} className="faint tiny">{about(a)}</p>)}
        </section>
        {!p.localProjectId && !p.ended && onAttach ? (
          <section className="shp-card" aria-label="Local project">
            <h4>Local project</h4>
            <p>This shared project isn’t linked to a local project on this PC yet, because joining didn’t finish here. Link it to a project you have, or to a new one in a folder.</p>
            <div className="tl-row"><button className="btn sm" disabled={!!busy} onClick={onAttach}>Attach to a local project…</button></div>
          </section>
        ) : null}
        <section className="shp-card" aria-label="Connection">
          <h4>Connection</h4>
          <dl className="sy-dl">
            <dt>Your role</dt><dd>{roleWords(p)}</dd>
            <dt>Host</dt><dd>{p.thisDeviceHosts ? 'This PC' : p.hostDeviceId ? <IdChip id={p.hostDeviceId} kind="device" /> : 'Not known yet'}</dd>
            <dt>Route</dt><dd>{p.connection === 'direct' ? 'Direct' : p.connection === 'relay' ? 'Through the relay' : p.connection === 'mixed' ? 'Some directly, some through the relay' : 'Not connected'}</dd>
            <dt>Local project</dt><dd>{p.localName ?? (p.localProjectId ? 'A local project' : 'Not attached')}</dd>
            <dt>Project id</dt><dd><code title={p.projectId}>{shortId(p.projectId)}</code></dd>
          </dl>
        </section>
        {pending.length ? (
          <section className="shp-card" aria-label="Waiting">
            <h4>Waiting</h4>
            <ul className="shp-pending">{pending.map((t) => <li key={t}>{t}</li>)}</ul>
          </section>
        ) : null}
      </div>
      <div className="shp-col">
        <section className="shp-card" aria-label="Members and devices">
          <h4>{`Members${p.members ? ` · ${p.members}` : ''}`}</h4>
          <Members {...{ detail, morePeople, peopleNext, peopleBusy, focus, onMorePeople }} />
        </section>
        {host ? (
          <section className="shp-card" aria-label="Invitations">
            <h4>Invitations</h4>
            {detail ? (detail.invitations.length ? (
              <ul className="shp-invites">
                {detail.invitations.map((i) => {
                  const focused = i.invitationId === focusInvitation;
                  return <li key={i.invitationId} className={focused ? 'focus' : undefined} aria-current={focused ? 'true' : undefined} ref={focused ? scrollTo : undefined}>
                    <span>{ROLE_LABEL[i.role]} · {i.route === 'lan' ? 'this network' : 'relay'}</span>
                    <StateTag tone={i.state === 'open' ? 'busy' : i.state === 'used' ? 'ok' : 'idle'} label={INVITATION_STATE_WORDS[i.state]} />
                    <span className="faint">{i.state === 'open' ? `expires ${whenWords(i.expiresAt)}` : `made ${whenWords(i.createdAt)}`}</span>
                    <span className="grow" />
                    {i.state === 'open' ? <button className="btn sm ghost" disabled={!!busy} onClick={() => onCancelInvitation(i.invitationId)} aria-label={`Cancel the ${ROLE_LABEL[i.role]} invitation`}>Cancel</button> : null}
                  </li>;
                })}
              </ul>
            ) : <p className="faint tiny">No invitations yet. An invitation is shown once when you make it, then only its state and expiry are kept here.</p>) : null}
          </section>
        ) : null}
        {detail ? <p className="shp-content faint tiny">{detail.content.note}</p> : null}
      </div>
    </div>
    {/* package 4E: the Documents tab, mounted here until the project workspace's tab registry (3E) takes it */}
  </div>;
}

/** The panel's header: title, the three views, and the two ways in. */
export function PanelHead({ view, onView, onShare, onJoin, children }: { view: 'projects' | 'identity' | 'connection'; onView: (v: 'projects' | 'identity' | 'connection') => void; onShare: () => void; onJoin: () => void; children?: ReactNode }) {
  return <header className="shp-head">
    <Users size={16} aria-hidden />
    <h3>Shared projects</h3>
    <div className="seg small" role="radiogroup" aria-label="Show">
      {(['projects', 'identity', 'connection'] as const).map((v) => <button key={v} type="button" role="radio" aria-checked={view === v} aria-pressed={view === v} onClick={() => onView(v)}>{v === 'projects' ? 'Projects' : v === 'identity' ? 'Identity' : 'Connection'}</button>)}
    </div>
    <span className="grow" />
    {children}
    <button className="btn sm" onClick={onJoin}><Link2 size={12} aria-hidden /> Paste invitation…</button>
    <button className="btn sm primary" onClick={onShare}><Plus size={12} aria-hidden /> Share a project…</button>
  </header>;
}
