import { useId, type ReactNode } from 'react';
import { CAPABILITY_LABEL, EXECUTION_ACTION_LABEL, ROLE_LABEL } from '@shared/collab/access';
import type { AccessView, AdminView, BackupInfo, ExportInfo, ImportInfo, RetentionPolicy } from '@shared/collab/lifecycle';
import { agentKey } from '@shared/collab/ids';
import type { CollabPersonView } from '@shared/collab/api';
import { StateTag } from '../ProjectsView';
import { shortId } from '../words';
import { Device, Who } from '../tabkit/ui';
import { agoWords, bytesWords, plural } from '../tabkit/words';
import { AgentName } from '../agents/AgentsView';
import type { AuditEntry, OwnershipAnswer, RetentionAnswer } from './api';
import { ACTION_WORDS, CONNECTION_WORDS, DURATION_WORDS, LIFECYCLE_WORDS, RETENTION_FIELDS, WHY_WORDS, type LifecycleAction } from './words';

/**
 * The administration tab's screens (package P3), pure: everything comes in as props. Members by the name they chose
 * beside their short id; capabilities, grants and audit entries in words; retention, backups and exports with their scope
 * stated. Untrusted text (names, labels, notes) is rendered as text.
 */

type People = Map<string, CollabPersonView>;

/** A person in the administration view: the name the project lists for them, else the label the view carries, with the short id. */
export function AdminWho({ personId, people, admin, me }: { personId: string; people: People; admin?: AdminView; me: string | null }) {
  if (people.has(personId)) return <Who personId={personId} people={people} me={me} />;
  const m = admin?.members.find((x) => x.personId === personId);
  return m?.label ? <span className="shp-name"><b>{m.label}</b><Who personId={personId} people={people} me={me} /></span> : <Who personId={personId} people={people} me={me} />;
}

export function ProjectSummary({ admin, ownership }: { admin: AdminView; ownership?: OwnershipAnswer }) {
  const lc = LIFECYCLE_WORDS[admin.project.lifecycle];
  return <dl className="p3-facts">
    <dt>State</dt><dd><StateTag tone={lc.tone} label={lc.label} /> <span className="faint">{lc.about}</span></dd>
    <dt>Hosted by</dt><dd><Device deviceId={admin.project.hostDeviceId} here={admin.project.role === 'host'} /> {admin.project.hosting === 'unavailable' ? <StateTag tone="warn" label="Hosting stopped" /> : null}</dd>
    {admin.project.hostingNote ? <><dt>Host’s note</dt><dd className="p3-pre">{admin.project.hostingNote}</dd></> : null}
    <dt>This PC</dt><dd>{admin.project.role === 'host' ? 'Hosts the project' : 'Holds a copy from the host'}</dd>
    <dt>Owners</dt><dd>{admin.owners.length} {ownership?.transfer ? <span className="faint">· a hand-over of ownership is waiting to be accepted</span> : null}</dd>
    <dt>History</dt><dd>{admin.project.headSeq !== null ? `up to entry ${admin.project.headSeq}` : 'as this PC’s copy holds it'} · authority {admin.project.epoch}</dd>
  </dl>;
}

export function MembersList({ admin, people, me }: { admin: AdminView; people: People; me: string | null }) {
  return <ul className="shp-people p3-members">
    {admin.members.map((m) => <li key={m.personId}>
      <div className="shp-person"><AdminWho personId={m.personId} people={people} admin={admin} me={me} /><span className="shp-role">{ROLE_LABEL[m.role]}{admin.owners.includes(m.personId) && m.role !== 'owner' ? ' · owner' : ''}</span>{m.status !== 'active' ? <StateTag tone="idle" label={m.status === 'left' ? 'Left' : 'Removed'} /> : null}</div>
      <details className="p3-caps"><summary>{plural(m.capabilities.length, 'capability', 'capabilities')}{m.capabilitiesFrom === 'role' ? ' (from the role. This PC holds a copy)' : ''}</summary><ul>{m.capabilities.map((c) => <li key={c}>{CAPABILITY_LABEL[c]}</li>)}</ul></details>
      <ul className="shp-devices">{m.devices.map((d) => <li key={d.deviceId}><Device deviceId={d.deviceId} here={d.thisDevice} /><StateTag tone={CONNECTION_WORDS[d.connection].tone} label={CONNECTION_WORDS[d.connection].label} /></li>)}{!m.devices.length ? <li className="faint">No device of theirs seen yet.</li> : null}</ul>
    </li>)}
  </ul>;
}

export function OfferedAgents({ admin, people, me }: { admin: AdminView; people: People; me: string | null }) {
  if (!admin.agents.length) return <p className="faint">No agent is offered to this project.</p>;
  return <ul className="p3-plain">{admin.agents.map((a) => <li key={agentKey(a.ref)}><AgentName agent={a.ref} label={a.label} /> <span className="faint">{a.runtime}</span> · <AdminWho personId={a.ref.personId} people={people} admin={admin} me={me} /> · <Device deviceId={a.ref.deviceId} /></li>)}</ul>;
}

export function GrantsList({ admin, people, me }: { admin: AdminView; people: People; me: string | null }) {
  if (!admin.grants.length) return <p className="faint">No device owner has granted others the use of agents or tools here.</p>;
  return <ul className="p3-plain p3-grant-list">
    {admin.grants.map((g) => <li key={g.grantId}>
      <div><AdminWho personId={g.grantedBy} people={people} admin={admin} me={me} /> lets {g.grantee.kind === 'members' ? 'every member' : <AdminWho personId={g.grantee.personId} people={people} admin={admin} me={me} />} use <Device deviceId={g.deviceId} /> {DURATION_WORDS[g.duration]}</div>
      <div className="shp-row-meta"><span>{g.actions.map((a) => EXECUTION_ACTION_LABEL[a]).join(', ')}</span><span>{g.agents === 'all' ? 'any of their agents' : plural(g.agents.length, 'agent')}</span><span>{g.scopes.length ? `in ${plural(g.scopes.length, 'scope')}` : 'anywhere they may'}</span>{g.expiresAt ? <span>ends {agoWords(g.expiresAt)}</span> : null}</div>
    </li>)}
    {admin.grantsMore ? <li className="faint">More grants exist than are shown here.</li> : null}
  </ul>;
}

export function ConnectionFacts({ admin }: { admin: AdminView }) {
  const c = admin.connection;
  return <dl className="p3-facts">
    <dt>Connection</dt><dd>{c.state}</dd>
    <dt>Devices connected</dt><dd>{c.peers} ({c.direct} directly, {c.relayed} through the relay)</dd>
    <dt>Runs in progress</dt><dd>{admin.activeRuns.note}</dd>
    <dt>Standby copies</dt><dd>{admin.standby.note}</dd>
  </dl>;
}

export function StorageFacts({ admin }: { admin: AdminView }) {
  const s = admin.storage;
  return <dl className="p3-facts">
    {/* a member's copy holds the project as the host sent it, not the log itself (package T2: it said "0 entries") */}
    {admin.project.role === 'replica' && s.events === 0
      ? <><dt>History</dt><dd>Kept by the host. This PC holds the project as the host sent it{admin.project.headSeq !== null ? `, up to entry ${admin.project.headSeq}` : ''}.</dd></>
      : <><dt>History on this PC</dt><dd>{plural(s.events, 'entry', 'entries')}, up to {s.lastSeq}</dd></>}
    <dt>Content</dt><dd>{plural(s.blobs, 'item')}, {bytesWords(s.blobBytes)}</dd>
    <dt>Waiting to send</dt><dd>{s.pendingOutbox ? plural(s.pendingOutbox, 'change') : 'Nothing'}</dd>
    {s.dedupFloorSeq !== null ? <><dt>Retried changes recognised from</dt><dd>entry {s.dedupFloorSeq}</dd></> : null}
    {s.readOnly ? <><dt>Read-only</dt><dd>A newer Lattice Aspect wrote it. Update to change it.</dd></> : null}
  </dl>;
}

export function RetentionForm({ policy, editable, onPolicy }: { policy: RetentionPolicy; editable: boolean; onPolicy: (p: RetentionPolicy) => void }) {
  const id = useId();
  return <div className="p3-retention">
    {RETENTION_FIELDS.map((f) => <div key={f.key} className="p3-ret-row">
      <label htmlFor={`${id}-${f.key}`}>{f.label}{f.applied ? <span className="p3-detail">{f.applied}</span> : null}</label>
      <span className="p3-ret-value"><input id={`${id}-${f.key}`} className="input sm" type="number" min={f.min} max={f.max} value={policy[f.key]} disabled={!editable} onChange={(e) => onPolicy({ ...policy, [f.key]: Number(e.target.value) })} /> <span className="faint">{f.unit}</span></span>
    </div>)}
  </div>;
}

export function RetentionState({ answer }: { answer: RetentionAnswer }) {
  return <>
    <p className="faint">{answer.from === 'project' ? 'The project’s own settings, set by an owner.' : 'The defaults: no owner has set the project’s own yet.'}</p>
    {answer.offline.needsSnapshot ? <p className="shp-banner" role="note">This PC was away longer than the host keeps the record of changes, so it needs a fresh copy; {plural(answer.offline.draftsKept, 'unsent change')} were kept here as drafts.</p> : <p className="faint">{answer.offline.supported}</p>}
    {answer.offline.note ? <p className="faint">{answer.offline.note}</p> : null}
    {answer.lastRun ? <div className="p3-ret-report"><h4>Last run, {agoWords(answer.lastRun.at)}</h4><ul className="shp-pending">
      <li>Removed {plural(answer.lastRun.removed.content, 'content item')}, {plural(answer.lastRun.removed.transfers, 'stalled transfer')}, {plural(answer.lastRun.removed.documentEpochs, 'old document snapshot')}.</li>
      <li>Kept {plural(answer.lastRun.kept.referenced, 'item')} still in use.</li>
      {answer.lastRun.notApplied.map((n) => <li key={n.field}>Not applied: {n.reason}</li>)}
    </ul></div> : null}
  </>;
}

export function BackupList({ projectId, backups, urlOf }: { projectId: string; backups: readonly BackupInfo[]; urlOf: (projectId: string, id: string) => string }) {
  if (!backups.length) return <p className="faint">No backup of this project on this PC yet.</p>;
  return <ul className="p3-plain">{backups.map((b) => <li key={b.backupId}>
    <span>{new Date(b.createdAt).toLocaleString()} · {bytesWords(b.bytes)} · up to entry {b.headSeq} · {plural(b.documents, 'document')}, {plural(b.blobs, 'content item')}</span>{' '}
    <a className="btn sm ghost" href={urlOf(projectId, b.backupId)} download>Save file</a>
  </li>)}</ul>;
}

export function ExportResult({ info, url }: { info: ExportInfo; url: string }) {
  return <div className="shp-preview">
    <h4>Export written</h4>
    <p>{Object.entries(info.sections).map(([k, n]) => `${n} ${k}`).join(', ')} · {bytesWords(info.bytes)}</p>
    {info.exclusions.length ? <><p>Left out:</p><ul>{info.exclusions.map((x) => <li key={x}>{x}</li>)}</ul></> : null}
    <a className="btn sm" href={url} download>Save the export file</a>
  </div>;
}

export function ImportResult({ info, people, me }: { info: ImportInfo; people: People; me: string | null }) {
  return <div className="shp-preview">
    <h4>Imported as a record</h4>
    <p><b>{info.name}</b>, exported {agoWords(info.exportedAt)} by <Who personId={info.exportedBy.personId} people={people} me={me} />.</p>
    <p>{Object.entries(info.sections).map(([k, n]) => `${n} ${k}`).join(', ')}.</p>
    <ul>{info.checks.map((c) => <li key={c}>{c}</li>)}</ul>
    <p className="faint">Nothing in it was run. Its checks are historical: they say this is the export it claims to be, not that anything was proved again on this PC.</p>
  </div>;
}

const AUDIT_WORDS: Record<string, string> = {
  'project.create': 'created the project', 'member.join': 'joined', 'member.leave': 'left', 'member.remove': 'removed a member', 'member.role': 'changed a role',
  'ownership.offer': 'offered ownership', 'ownership.accept': 'accepted ownership', 'ownership.cancel': 'cancelled an ownership hand-over',
  'project.archive': 'archived the project', 'project.restore': 'restored the project', 'project.delete': 'deleted the project', 'hosting.notice': 'said hosting changes',
  'project.retention.set': 'changed retention', 'agent.offer': 'offered an agent', 'agent.withdraw': 'withdrew an agent', 'agent.terms.set': 'set an agent’s terms',
  'agent.assign': 'asked an agent for work', 'agent.run.cancel': 'asked to stop a run', 'agent.run.retry': 'retried a run', 'grant.create': 'granted use of a device', 'grant.revoke': 'revoked a grant',
  'share.terminal.offer': 'offered a terminal', 'share.terminal.grant': 'changed terminal access', 'share.terminal.stop': 'stopped sharing a terminal', 'share.preview.offer': 'offered a preview',
  'share.preview.grant': 'changed preview access', 'share.preview.stop': 'stopped sharing a preview',
};
export const auditWords = (type: string): string => AUDIT_WORDS[type] ?? type.replace(/[._]/g, ' ');

export function AuditList({ entries, people, admin, me }: { entries: readonly AuditEntry[]; people: People; admin?: AdminView; me: string | null }) {
  if (!entries.length) return <p className="faint">No history you may see yet.</p>;
  return <ol className="p3-audit">{entries.map((e) => <li key={e.seq}>
    <span className="p3-seq">{e.seq}</span>
    <span><AdminWho personId={e.actor.personId} people={people} admin={admin} me={me} />{e.actor.agent ? <span className="faint"> (through agent {e.actor.agent})</span> : null} {auditWords(e.type)}{e.redacted ? <span className="faint"> · details withheld</span> : null}</span>
    <span className="grow" />
    <span className="faint">{agoWords(e.issuedAt)}</span>
  </li>)}</ol>;
}

export function AccessResult({ access, people, me }: { access: AccessView; people: People; me: string | null }) {
  return <div className="p3-access">
    <p><b>{access.resource ? access.resource.name : access.scope.label}</b>{access.resource ? <span className="faint"> in {access.scope.label}</span> : null} · {access.scope.restricted ? 'restricted: only the people listed' : 'every member'}{access.basis === 'copy' ? <span className="faint"> · as this PC’s copy knows it</span> : null}</p>
    <h4>People</h4>
    <ul className="p3-plain">{access.people.map((p) => <li key={p.personId}><Who personId={p.personId} people={people} me={me} /> <span className="shp-role">{ROLE_LABEL[p.role]}, {WHY_WORDS[p.why]}</span><details className="p3-caps"><summary>{plural(p.capabilities.length, 'capability', 'capabilities')} here</summary><ul>{p.capabilities.map((c) => <li key={c}>{CAPABILITY_LABEL[c]}</li>)}</ul></details></li>)}</ul>
    <h4>Devices that run work for others here</h4>
    {access.devices.length ? <ul className="p3-plain">{access.devices.map((d, i) => <li key={`${d.deviceId}-${i}`}><Device deviceId={d.deviceId} /> by <Who personId={d.grantedBy} people={people} me={me} />, for {d.forWhom === 'members' ? 'every member' : <Who personId={d.forWhom} people={people} me={me} />}: {d.actions.map((a) => EXECUTION_ACTION_LABEL[a]).join(', ')}</li>)}</ul> : <p className="faint">None.</p>}
  </div>;
}

/** One lifecycle action as a row: its name, what it does in a line, and its button (or why it is not offered). */
export function ActionRow({ action, offered, why, onAct, busy, children }: { action: LifecycleAction; offered: boolean; why?: string | null; onAct: () => void; busy?: boolean; children?: ReactNode }) {
  const w = ACTION_WORDS[action];
  return <li className="p3-action">
    <div><b>{w.label.replace(/…$/, '')}</b><p>{w.about}</p>{!offered && why ? <p className="faint">{why}</p> : null}{children}</div>
    {offered ? <button className={`btn sm${action === 'delete' || action === 'remove-copy' || action === 'leave' ? ' p3-danger-btn' : ''}`} onClick={onAct} disabled={busy}>{w.label}</button> : null}
  </li>;
}

export const deviceShort = (id: string) => `device ${shortId(id)}`;
