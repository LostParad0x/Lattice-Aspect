import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { CircleDot, Plus, ShieldCheck } from 'lucide-react';
import { SHARED_ISSUE_LIMITS, VERIFICATION_POLICIES, type EvidenceView, type SharedIssueSummary, type SharedIssueView, type VerificationPolicy } from '@shared/collab/issues';
import { ISSUE_PRIORITIES, ISSUE_STATUSES, ISSUE_TYPES, OPEN_STATUSES, type IssuePriority, type IssueStatus, type IssueType } from '@shared/issues';
import type { TaskOwner } from '@shared/collab/room';
import type { CollabPersonView } from '@shared/collab/api';
import { EmptyState, Modal } from '../../components/ui';
import { useShared } from '../../queries/shared';
import { PRIORITY_LABEL, TYPE_LABEL } from '../../issues/view';
import { newRequestKey } from '../api';
import { StateTag } from '../ProjectsView';
import { shortId } from '../words';
import { ActorLabel, Outcome, PersonLabel, ProjectBanners, ReadState, actorWords, readRefusal, refreshProject, roleCannot, useAction, useMe, type Me } from '../knowledge/common';
import { roomQuery, scopeLabel, scopesOf } from '../knowledge/data';
import { ConflictBox, ScopeField, useSourceTitles } from '../knowledge/KnowledgeTab';
import { workApi, type IssueFields } from './api';
import { artifactsQuery, issueEvidenceQuery, issueQuery, issuesQuery } from './data';
import { EvidenceList } from './Evidence';
import { ATTEMPT_STATE_WORDS, EVIDENCE_WORDS, POLICY_WORDS, VERIFICATION_TONE, VERIFICATION_WORDS, closeCheck, nextStatuses, revisionWords, statusWords } from './words';
import '../knowledge/collab-tabs.css';

/**
 * The shared project's Issues tab (package P1; BRIEF 8.4 and 12): shared issues with their status, type and priority in the
 * Issues board's own colours and always beside their words, owners, dependencies, acceptance criteria, links to proposals,
 * reviews, decisions and evidence, the one execution owner, and the attempt → fix → verification chain. Every edit is
 * made against the revision the person read; a refused stale edit shows the issue as it is now and lets the person make
 * their change again. Closing as resolved follows the issue's verification policy and says what is missing.
 */

export function StatusChip({ status }: { status: IssueStatus }) { return <span className={`ckt-chip ic-s-${status}${status === 'cancelled' ? ' struck' : ''}`}>{statusWords(status)}</span>; }
export function TypeChip({ type }: { type: IssueType }) { return <span className={`ckt-chip soft ic-t-${type}`}><i aria-hidden />{TYPE_LABEL[type]}</span>; }
export function PriorityChip({ priority }: { priority: IssuePriority }) { return <span className={`ckt-chip soft ic-p-${priority}`}><i aria-hidden />{PRIORITY_LABEL[priority]}</span>; }

type Filter = 'open' | 'all' | IssueStatus;

export function IssuesTab({ projectId }: { projectId: string }) {
  const me = useMe(projectId);
  const { data, error } = useShared(issuesQuery(projectId));
  const room = useShared(roomQuery(projectId)).data;
  const scopes = useMemo(() => scopesOf(room), [room]);
  const [filter, setFilter] = useState<Filter>('open');
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const all = data?.issues ?? [];
  const list = all.filter((i) => filter === 'all' || (filter === 'open' ? OPEN_STATUSES.includes(i.status) : i.status === filter));
  const pick = selected && all.some((i) => i.issueId === selected) ? selected : list[0]?.issueId ?? null;
  return <section className="ckt" aria-label="Shared issues">
    <header className="ckt-head">
      <CircleDot size={15} aria-hidden />
      <h3>Issues</h3>
      <select className="input sm" value={filter} onChange={(e) => setFilter(e.target.value as Filter)} aria-label="Show issues that are">
        <option value="open">Open</option><option value="all">Every issue</option>{ISSUE_STATUSES.map((s) => <option key={s} value={s}>{statusWords(s)}</option>)}
      </select>
      {data ? <span className="faint tiny">{data.total} in the project</span> : null}
      <span className="grow" />
      {me.can('tasks.manage') ? <button className="btn sm primary" onClick={() => setCreating(true)}><Plus size={12} aria-hidden /> New shared issue…</button> : <span className="faint tiny">{roleCannot(me.role, 'open issues')}</span>}
    </header>
    <div className="ckt-body">
      <ProjectBanners me={me} partial={room?.history === 'partial'} />
      <div className="ckt-split">
        <div className="ckt-list-col">
          <ReadState what="the shared issues" loading={!data && !error} error={!data ? readRefusal(error) ?? error ?? null : null} onRetry={() => issuesQuery(projectId).refresh()}>
            {data ? <IssueList issues={list} people={me.people} selected={pick} onSelect={setSelected} empty={!all.length} /> : null}
            {data?.next ? <p className="faint tiny">The first 100 issues are listed.</p> : null}
            {data && error ? <p className="ckt-stale" role="status">Showing what was read last: {error}</p> : null}
          </ReadState>
        </div>
        <div className="ckt-detail-col">
          {pick ? <IssueLoader key={pick} projectId={projectId} issueId={pick} me={me} all={all} scopeText={(id) => scopeLabel(scopes, id)} onOpen={setSelected} /> : null}
        </div>
      </div>
    </div>
    {creating ? <NewIssueDialog projectId={projectId} scopes={scopes} me={me} onClose={() => setCreating(false)} /> : null}
  </section>;
}

export function IssueList({ issues, people, selected, onSelect, empty }: { issues: readonly SharedIssueSummary[]; people: ReadonlyMap<string, CollabPersonView>; selected: string | null; onSelect: (id: string) => void; empty: boolean }) {
  if (empty) return <EmptyState title="No shared issues yet">A shared issue is an Issues board record that everyone in the project sees: its owners, what it depends on, how it is accepted, and the evidence for it.</EmptyState>;
  if (!issues.length) return <p className="ckt-quiet">No issue is in that state.</p>;
  return <ul className="ckt-list" aria-label="Shared issues">
    {issues.map((i) => <li key={i.issueId}>
      <button className={`ckt-row${i.issueId === selected ? ' on' : ''}`} aria-current={i.issueId === selected ? 'true' : undefined} onClick={() => onSelect(i.issueId)}>
        <span className="ckt-row-head"><b>{i.title}</b><span className="grow" /><StatusChip status={i.status} /></span>
        <span className="ckt-row-meta"><TypeChip type={i.type} /><PriorityChip priority={i.priority} />{i.owners.length ? <span>{i.owners.map((o) => ownerWords(o, people)).join(', ')}</span> : <span className="faint">No owner</span>}</span>
        <span className="ckt-row-marks"><StateTag tone={VERIFICATION_TONE[i.verification.state]} label={VERIFICATION_WORDS[i.verification.state].split(':')[0]!} />{i.evidence ? <span className="ckt-mark">{`${i.evidence} evidence`}</span> : null}{i.dependsOn.length ? <span className="ckt-mark">{`depends on ${i.dependsOn.length}`}</span> : null}</span>
      </button>
    </li>)}
  </ul>;
}

export const ownerWords = (o: TaskOwner, people: ReadonlyMap<string, CollabPersonView>) => (o.kind === 'person' ? actorWords({ personId: o.personId, agent: null }, people) : actorWords({ personId: o.agent.personId, agent: o.agent }, people));

function IssueLoader({ projectId, issueId, me, all, scopeText, onOpen }: { projectId: string; issueId: string; me: Me; all: readonly SharedIssueSummary[]; scopeText: (id: string) => string; onOpen: (id: string) => void }) {
  const { data, error } = useShared(issueQuery(projectId, issueId));
  const ev = useShared(issueEvidenceQuery(projectId, issueId));
  const artifacts = useShared(artifactsQuery(projectId)).data?.artifacts;
  const artifactNames = useMemo(() => new Map((artifacts ?? []).map((a) => [a.artifactId, a.name])), [artifacts]);
  const sources = useSourceTitles(projectId);
  const linkTitles = useMemo(() => {
    const m = new Map(sources);
    for (const e of ev.data?.evidence ?? []) m.set(`evidence:${e.evidenceId}`, `${EVIDENCE_WORDS[e.kind].label}${e.check ? `: ${e.check.command}` : e.summary ? `: ${e.summary.slice(0, 80)}` : ''}`);
    return m;
  }, [sources, ev.data]);
  if (!data) return <ReadState what="the issue" loading={!error} error={error ? readRefusal(error) ?? error : null} onRetry={() => issueQuery(projectId, issueId).refresh()} />;
  return <IssueDetail projectId={projectId} issue={data} evidence={ev.data?.evidence ?? null} me={me} all={all} scopeText={scopeText(data.scopeId)} onOpen={onOpen} artifactNames={artifactNames} linkTitles={linkTitles} />;
}

export function IssueDetail({ projectId, issue: i, evidence, me, all, scopeText, onOpen, artifactNames, linkTitles }: { projectId: string; issue: SharedIssueView; evidence: readonly EvidenceView[] | null; me: Me; all: readonly SharedIssueSummary[]; scopeText: string; onOpen: (id: string) => void; artifactNames: ReadonlyMap<string, string>; linkTitles?: ReadonlyMap<string, string> }) {
  const [editing, setEditing] = useState(false);
  const titleOf = (id: string) => all.find((x) => x.issueId === id);
  const current = i.attempts.find((a) => a.attemptId === i.currentAttemptId) ?? null;
  return <div className="ckt-detail">
    <div className="ckt-main">
      <article className="ckt-card" aria-label={`Issue: ${i.title}`}>
        <h4 className="ckt-title">{i.title}</h4>
        <p className="ckt-marks"><StatusChip status={i.status} /><TypeChip type={i.type} /><PriorityChip priority={i.priority} /><span className="faint">{scopeText} · r{i.revision}</span></p>
        {i.status === 'closed' ? <p className="faint">Closed {i.resolution === 'duplicate' && i.duplicateOf ? <>as a duplicate of <button className="linkish" onClick={() => onOpen(i.duplicateOf!)}>{titleOf(i.duplicateOf)?.title ?? `issue ${shortId(i.duplicateOf.split(':').pop())}`}</button></> : 'as resolved'}.</p> : null}
        {editing ? <EditIssueForm projectId={projectId} issue={i} me={me} all={all} onDone={() => setEditing(false)} /> : <>
          {i.description ? <div className="ckt-text">{i.description}</div> : <p className="faint">No description.</p>}
          <h4>Acceptance criteria</h4>
          {i.criteria.length ? <ul className="ckt-criteria">{i.criteria.map((c, n) => <li key={n}>{c}</li>)}</ul> : <p className="faint tiny">None written.</p>}
          {me.can('tasks.manage') ? <div className="tl-row"><button className="btn sm" onClick={() => setEditing(true)}>Edit…</button></div> : null}
        </>}
        {i.local ? <p className="faint tiny">Shared from this PC’s Issues board. Changes made here are not copied back to the board yet.</p> : null}
      </article>
      <StatusCard projectId={projectId} issue={i} me={me} all={all} />
      <section className="ckt-card" aria-label="Attempts and verification">
        <h4>Work on it</h4>
        <ExecutionOwner projectId={projectId} issue={i} me={me} />
        {i.attempts.length ? <ol className="ckt-attempts">{[...i.attempts].reverse().map((a) => <li key={a.attemptId} className={a.attemptId === i.currentAttemptId ? 'current' : undefined}>
          <p><b>Attempt {a.number}</b> <span className={`ckt-attempt s-${a.state}`}>{ATTEMPT_STATE_WORDS[a.state]}</span>{a.attemptId === i.currentAttemptId ? <span className="faint"> · current</span> : null}</p>
          <p className="ckt-version-who"><span className="faint">Started by</span> <ActorLabel actor={a.executor} people={me.people} device /></p>
          {a.reason ? <p className="faint">{a.reason}</p> : null}
          {a.state === 'reported' || a.summary ? <div className="ckt-fix"><p><b>Reported fix</b>{a.reportedBy ? <> by {actorWords(a.reportedBy, me.people)}</> : null}{a.source ? <span className="faint"> · on {revisionWords({ source: a.source, document: null })}</span> : null}</p>{a.summary ? <p>{a.summary}</p> : null}<p className="faint tiny">A reported fix is a claim: it verifies nothing by itself.</p></div> : null}
          {a.changes.length ? <ul className="ckt-changes">{a.changes.map((c, n) => <li key={n}>{c.kind === 'commit' ? `Commit ${c.sha.slice(0, 10)}${c.summary ? `: ${c.summary}` : ''}` : c.kind === 'file' ? `File ${c.path}${c.summary ? `: ${c.summary}` : ''}` : c.kind === 'artifact' ? `${artifactNames.get(c.artifactId) ?? 'An artifact'}, a version` : c.kind === 'fingerprint' ? `Source ${c.fingerprint.slice(0, 16)}` : c.text}</li>)}</ul> : null}
        </li>)}</ol> : <p className="faint tiny">No attempt yet. An attempt is started by the execution owner of the room task it is done under.</p>}
        <div className="ckt-verify">
          <p><StateTag tone={VERIFICATION_TONE[i.verification.state]} label={i.verification.label || VERIFICATION_WORDS[i.verification.state]} />{i.verification.kind ? <span className="faint"> · by {i.verification.kind === 'check' ? 'a check with test evidence' : 'acceptance'}</span> : null}</p>
          {i.verifications.length ? <ul className="ckt-verifications">{i.verifications.map((v, n) => <li key={n}><span>{v.kind === 'check' ? 'Check' : 'Acceptance'} {v.result === 'passed' ? 'passed' : 'failed'}</span><span className="faint">by</span><PersonLabel personId={v.by} people={me.people} />{!v.applies ? <StateTag tone="warn" label="For an earlier revision" /> : null}{v.note ? <span className="faint">· {v.note}</span> : null}</li>)}</ul> : null}
          {current?.state === 'reported' && me.can('tasks.status') ? <VerifyForm projectId={projectId} issue={i} evidence={evidence ?? []} me={me} /> : null}
        </div>
      </section>
    </div>
    <aside className="ckt-side">
      <section className="ckt-card" aria-label="Owners and dependencies">
        <h4>Owners</h4>
        {i.owners.length ? <ul className="ckt-plain">{i.owners.map((o) => <li key={o.kind === 'person' ? o.personId : `${o.agent.deviceId}:${o.agent.localAgentId}`}>{o.kind === 'person' ? <PersonLabel personId={o.personId} people={me.people} /> : <ActorLabel actor={{ personId: o.agent.personId, deviceId: o.agent.deviceId, agent: o.agent }} people={me.people} device />}</li>)}</ul> : <p className="faint tiny">No owner. Owners answer for it. The one execution owner is whoever owns the task an attempt runs under.</p>}
        <h4>Depends on</h4>
        {i.dependsOn.length ? <ul className="ckt-plain">{i.dependsOn.map((d) => { const x = titleOf(d); return <li key={d}>{x ? <StatusChip status={x.status} /> : null} <button className="linkish" onClick={() => onOpen(d)}>{x?.title ?? `issue ${shortId(d.split(':').pop())}`}</button></li>; })}</ul> : <p className="faint tiny">Nothing.</p>}
      </section>
      <section className="ckt-card" aria-label="Links">
        <h4>Links</h4>
        {i.links.length ? <ul className="ckt-links">{i.links.map((l, n) => <li key={n}><span className="ckt-link-type">{LINK_LABEL[l.type]}{l.type === 'issue' ? ` (${l.relation.replace(/-/g, ' ')})` : ''}</span>
          {l.type === 'issue' ? <button className="linkish" onClick={() => onOpen(l.id)}>{titleOf(l.id)?.title ?? shortId(l.id.split(':').pop())}</button>
            : l.type === 'artifact' ? <span>{artifactNames.get(l.id) ?? 'An artifact'}{l.versionId ? <span className="faint"> · a proposed version</span> : null}</span>
              : linkTitles?.get(`${l.type}:${l.id}`) ? <span className="ckt-clip" title={l.id}>{linkTitles.get(`${l.type}:${l.id}`)}</span> : <code>{shortId(l.id.split(':').pop() ?? l.id)}</code>}
        </li>)}</ul> : <p className="faint tiny">Not linked to proposals, decisions, reviews or evidence yet.</p>}
      </section>
      <section className="ckt-card" aria-label="Evidence">
        <h4>{`Evidence${i.evidence ? ` · ${i.evidence}` : ''}`}</h4>
        {evidence === null ? <p className="ckt-quiet" role="status">Reading evidence…</p> : <EvidenceList evidence={evidence} people={me.people} artifactNames={artifactNames} empty="No evidence recorded for this issue yet. A message saying “done” is not evidence." />}
      </section>
      <section className="ckt-card" aria-label="History">
        <h4>History</h4>
        <p className="faint tiny">Opened by {actorWords(i.createdBy, me.people)}.</p>
        {i.history.length ? <ol className="ckt-timeline">{i.history.map((h, n) => <li key={n}><StatusChip status={h.from} /> <span aria-label="to">→</span> <StatusChip status={h.to} /> <span className="faint">by</span> <ActorLabel actor={h.by} people={me.people} />{h.reason ? <span className="faint"> · {h.reason}</span> : null}</li>)}</ol> : null}
      </section>
    </aside>
  </div>;
}

const LINK_LABEL: Record<SharedIssueView['links'][number]['type'], string> = { task: 'Task', decision: 'Decision', message: 'Discussion', document: 'Document', artifact: 'Proposal', evidence: 'Evidence', issue: 'Issue' };

/** The one execution owner: whoever started the current attempt, or the owner of the room task the issue names. */
function ExecutionOwner({ projectId, issue: i, me }: { projectId: string; issue: SharedIssueView; me: Me }) {
  const current = i.attempts.find((a) => a.attemptId === i.currentAttemptId);
  const taskId = current?.taskId ?? i.links.find((l) => l.type === 'task')?.id ?? null;
  const [task, setTask] = useState<{ owner: TaskOwner | null; title: string } | null | 'error'>(null);
  useEffect(() => {
    if (current || !taskId) return;
    let live = true;
    workApi.task(projectId, taskId).then((t) => { if (live) setTask({ owner: t.owner, title: t.title }); }).catch(() => { if (live) setTask('error'); });
    return () => { live = false; };
  }, [projectId, taskId, current]);
  if (current) return <p className="ckt-owner-line"><ShieldCheck size={13} aria-hidden /> <b>Execution owner</b> <ActorLabel actor={current.executor} people={me.people} device /></p>;
  if (!taskId) return <p className="faint tiny">No execution owner yet: the issue names no task, and nobody has started an attempt.</p>;
  if (task === null) return <p className="ckt-quiet" role="status">Reading its task…</p>;
  if (task === 'error') return <p className="faint tiny">Its task could not be read here.</p>;
  return <p className="ckt-owner-line"><ShieldCheck size={13} aria-hidden /> <b>Execution owner</b> {task.owner ? <span>{ownerWords(task.owner, me.people)}</span> : <span className="faint">not claimed yet</span>} <span className="faint">· task “{task.title}”</span></p>;
}

// ---------------------------------------------------------------- status and closing

export function StatusCard({ projectId, issue: i, me, all }: { projectId: string; issue: SharedIssueView; me: Me; all: readonly SharedIssueSummary[] }) {
  const [to, setTo] = useState<IssueStatus | ''>('');
  const [reason, setReason] = useState('');
  const [dup, setDup] = useState('');
  const act = useAction();
  const id = useId();
  const missing = closeCheck(i);
  const open = OPEN_STATUSES.includes(i.status);
  const move = (target: IssueStatus, resolution: 'resolved' | 'duplicate' | null, duplicateOf: string | null) => act.run(`to ${target}`, () => workApi.transition(projectId, i.issueId, { expectedRevision: i.revision, to: target, reason, resolution, duplicateOf, requestKey: newRequestKey() }), (r) => { refreshProject(projectId); setTo(''); setReason(''); return { kind: 'done', durability: r.durability }; });
  const refused = act.outcome?.kind === 'refused' ? act.outcome.refusal : null;
  const conflict = refused?.code === 'CONFLICT' && refused.current ? refused.current as SharedIssueView : null;
  if (!me.can('tasks.manage')) return <section className="ckt-card" aria-label="Status"><h4>Status</h4><p className="faint tiny">{roleCannot(me.role, 'change an issue’s status')}</p><p className="faint tiny">{POLICY_WORDS[i.policy]}</p></section>;
  return <section className="ckt-card" aria-label="Status and closing">
    <h4>Status and closing</h4>
    <p className="faint tiny">{POLICY_WORDS[i.policy]}</p>
    {open ? <div className={`ckt-close${missing ? ' blocked' : ' ready'}`}>
      {missing ? <p><b>Not ready to close as resolved.</b> {missing}</p> : <p><b>Ready to close as resolved:</b> the fix is verified as its policy asks.</p>}
      <div className="tl-row"><button className="btn sm primary" disabled={!!missing || !!act.busy} aria-describedby={`${id}-why`} onClick={() => void move('closed', 'resolved', null)}>{act.busy === 'to closed' ? 'Closing…' : 'Close as resolved'}</button></div>
      <span id={`${id}-why`} className="sr-only">{missing ?? 'The fix is verified.'}</span>
    </div> : null}
    <div className="ckt-form-grid">
      <div className="field"><label className="label" htmlFor={`${id}-to`}>Move to</label><select id={`${id}-to`} className="input" value={to} onChange={(e) => setTo(e.target.value as IssueStatus)}><option value="">Choose a status…</option>{nextStatuses(i.status).map((s) => <option key={s} value={s}>{statusWords(s)}</option>)}{open ? <option value="closed">Closed as a duplicate…</option> : null}</select></div>
      {to === 'closed' ? <div className="field"><label className="label" htmlFor={`${id}-d`}>Duplicate of</label><select id={`${id}-d`} className="input" value={dup} onChange={(e) => setDup(e.target.value)}><option value="">Choose the issue…</option>{all.filter((x) => x.issueId !== i.issueId).map((x) => <option key={x.issueId} value={x.issueId}>{x.title}</option>)}</select></div> : null}
      <div className="field"><label className="label" htmlFor={`${id}-r`}>Reason (optional)</label><input id={`${id}-r`} className="input" value={reason} maxLength={SHARED_ISSUE_LIMITS.reasonChars} onChange={(e) => setReason(e.target.value)} /></div>
    </div>
    {i.status === 'closed' && (to === 'backlog' || to === 'ready') ? <p className="faint tiny">Reopening marks the reported fix as failed: a new attempt is needed.</p> : null}
    <div className="tl-row"><button className="btn sm" disabled={!to || (to === 'closed' && !dup) || !!act.busy} onClick={() => void (to === 'closed' ? move('closed', 'duplicate', dup) : move(to as IssueStatus, null, null))}>{act.busy?.startsWith('to ') && act.busy !== 'to closed' ? 'Moving…' : 'Move'}</button></div>
    {conflict ? <ConflictBox what="issue" current={<p><StatusChip status={conflict.status} /> <span className="faint">r{conflict.revision}</span></p>} onRedo={() => { act.clear(); refreshProject(projectId); }} /> : <Outcome outcome={act.outcome} />}
  </section>;
}

export function VerifyForm({ projectId, issue: i, evidence, me }: { projectId: string; issue: SharedIssueView; evidence: readonly EvidenceView[]; me: Me }) {
  const usable = evidence.filter((e) => (e.kind === 'tested-revision' || e.kind === 'installed-behaviour') && e.issueId === i.issueId && e.current !== false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [result, setResult] = useState<'passed' | 'failed'>('passed');
  const [note, setNote] = useState('');
  const act = useAction();
  const key = useRef(newRequestKey());
  const id = useId();
  const owner = i.owners.some((o) => o.kind === 'person' && o.personId === me.personId);
  const acceptanceOnly = chosen.length === 0;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run('verify', () => workApi.verify(projectId, i.issueId, { expectedRevision: i.revision, attemptId: i.currentAttemptId!, evidenceIds: chosen, result, note, requestKey: key.current }), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; });
    key.current = newRequestKey();
    if (r) { setChosen([]); setNote(''); }
  };
  return <form className="ckt-form ckt-verify-form" onSubmit={submit} aria-label="Verify the reported fix">
    <h4>Verify the reported fix</h4>
    <p className="faint tiny">With test evidence it is a check, and it counts only for the revision the evidence was recorded against. Without evidence it is an acceptance, which only an owner or maintainer may give.</p>
    {usable.length ? <fieldset className="ckt-fieldset"><legend className="label">Evidence it rests on</legend>{usable.map((e) => <label key={e.evidenceId} className="ckt-check"><input type="checkbox" checked={chosen.includes(e.evidenceId)} onChange={(x) => setChosen(x.target.checked ? [...chosen, e.evidenceId] : chosen.filter((c) => c !== e.evidenceId))} /> <span className="ckt-ev-mark" aria-hidden>{EVIDENCE_WORDS[e.kind].mark}</span>{EVIDENCE_WORDS[e.kind].label}: {e.check?.command ?? e.instance ?? e.summary.slice(0, 80)} <span className="faint">· {revisionWords(e)}</span></label>)}</fieldset> : <p className="faint tiny">No tested revision or observed installed behaviour is recorded for the revision the fix is on now.</p>}
    <div className="ckt-form-grid">
      <div className="field"><label className="label" htmlFor={`${id}-res`}>Result</label><select id={`${id}-res`} className="input" value={result} onChange={(e) => setResult(e.target.value as 'passed' | 'failed')}><option value="passed">It works</option><option value="failed">It does not work</option></select></div>
      <div className="field"><label className="label" htmlFor={`${id}-n`}>Note (optional)</label><input id={`${id}-n`} className="input" value={note} maxLength={SHARED_ISSUE_LIMITS.reasonChars} onChange={(e) => setNote(e.target.value)} /></div>
    </div>
    {acceptanceOnly && !(owner || me.role === 'owner' || me.role === 'maintainer') ? <p className="faint tiny">Choose evidence above: without it this would be an acceptance, which your role cannot give.</p> : null}
    <Outcome outcome={act.outcome} />
    <div className="tl-row"><button className="btn sm primary" type="submit" disabled={!!act.busy || (acceptanceOnly && !(owner || me.role === 'owner' || me.role === 'maintainer'))}>{act.busy ? 'Sending…' : acceptanceOnly ? 'Record my acceptance' : 'Record the check'}</button></div>
  </form>;
}

// ---------------------------------------------------------------- editing and creating

interface FieldsForm { title: string; description: string; type: IssueType; priority: IssuePriority; criteria: string; policy: VerificationPolicy; owners: string[]; dependsOn: string[] }
const formOf = (i: Pick<SharedIssueView, 'title' | 'description' | 'type' | 'priority' | 'criteria' | 'policy' | 'owners' | 'dependsOn'>): FieldsForm => ({
  title: i.title, description: i.description, type: i.type, priority: i.priority, criteria: i.criteria.join('\n'), policy: i.policy,
  owners: i.owners.filter((o) => o.kind === 'person').map((o) => (o as { personId: string }).personId), dependsOn: [...i.dependsOn],
});

/**
 * The fields that changed between what the person read (`base`) and what they wrote, as the update's `set`. Agent owners
 * are kept as they were: the form edits people only.
 */
export function changedFields(base: SharedIssueView, f: FieldsForm): Partial<IssueFields> {
  const set: Partial<IssueFields> = {};
  const criteria = f.criteria.split('\n').map((c) => c.trim()).filter(Boolean);
  if (f.title.trim() !== base.title) set.title = f.title.trim();
  if (f.description !== base.description) set.description = f.description;
  if (f.type !== base.type) set.type = f.type;
  if (f.priority !== base.priority) set.priority = f.priority;
  if (f.policy !== base.policy) set.policy = f.policy;
  if (criteria.join('\n') !== base.criteria.join('\n')) set.criteria = criteria;
  const people = base.owners.filter((o) => o.kind === 'person').map((o) => (o as { personId: string }).personId);
  if (people.join(',') !== f.owners.join(',')) set.owners = [...f.owners.map((personId) => ({ kind: 'person' as const, personId })), ...base.owners.filter((o) => o.kind === 'agent')];
  if (base.dependsOn.join(',') !== f.dependsOn.join(',')) set.dependsOn = f.dependsOn;
  return set;
}

function EditIssueForm({ projectId, issue, me, all, onDone }: { projectId: string; issue: SharedIssueView; me: Me; all: readonly SharedIssueSummary[]; onDone: () => void }) {
  const [base, setBase] = useState(issue);
  const [f, setF] = useState(() => formOf(issue));
  const [conflict, setConflict] = useState<SharedIssueView | null>(null);
  const act = useAction();
  const key = useRef(newRequestKey());
  const set = changedFields(base, f);
  const refused = act.outcome?.kind === 'refused' ? act.outcome.refusal : null;
  useEffect(() => { if (refused?.code === 'CONFLICT' && refused.current) setConflict(refused.current as SharedIssueView); }, [refused]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = await act.run('update', () => workApi.updateIssue(projectId, issue.issueId, base.revision, set, key.current), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; });
    key.current = newRequestKey();
    if (r && r.durability === 'accepted') onDone();
  };
  return <form className="ckt-form" onSubmit={submit} aria-label="Edit the issue">
    <IssueFieldsEditor f={f} setF={setF} people={me.detail?.people ?? []} issues={all.filter((x) => x.issueId !== issue.issueId)} />
    {conflict ? <ConflictBox what="issue" current={<ConflictSummary now={conflict} mine={set} />} onRedo={() => { setBase(conflict); setConflict(null); act.clear(); }} /> : <Outcome outcome={act.outcome} />}
    <div className="tl-row"><button className="btn sm primary" type="submit" disabled={!!act.busy || !!conflict || !Object.keys(set).length || !f.title.trim()}>{act.busy ? 'Sending…' : 'Save'}</button><button className="btn sm ghost" type="button" onClick={onDone}>Cancel</button></div>
  </form>;
}

/** The issue as it is now, for each field the person changed: the current value beside theirs. */
function ConflictSummary({ now, mine }: { now: SharedIssueView; mine: Partial<IssueFields> }) {
  const rows: Array<[string, string, string]> = [];
  if (mine.title !== undefined) rows.push(['Title', now.title, mine.title]);
  if (mine.description !== undefined) rows.push(['Description', now.description, mine.description]);
  if (mine.type) rows.push(['Type', TYPE_LABEL[now.type], TYPE_LABEL[mine.type]]);
  if (mine.priority) rows.push(['Priority', PRIORITY_LABEL[now.priority], PRIORITY_LABEL[mine.priority]]);
  if (mine.policy) rows.push(['Policy', now.policy, mine.policy]);
  if (mine.criteria) rows.push(['Criteria', now.criteria.join('; '), mine.criteria.join('; ')]);
  if (mine.owners) rows.push(['Owners', `${now.owners.length}`, `${mine.owners.length}`]);
  if (mine.dependsOn) rows.push(['Depends on', `${now.dependsOn.length}`, `${mine.dependsOn.length}`]);
  return <table className="ckt-diff ui-table"><thead><tr><th scope="col">Field</th><th scope="col">Now</th><th scope="col">Yours</th></tr></thead><tbody>{rows.map(([k, a, b]) => <tr key={k}><th scope="row">{k}</th><td>{a}</td><td>{b}</td></tr>)}</tbody></table>;
}

function IssueFieldsEditor({ f, setF, people, issues }: { f: FieldsForm; setF: (f: FieldsForm) => void; people: readonly CollabPersonView[]; issues: readonly SharedIssueSummary[] }) {
  const id = useId();
  return <>
    <div className="field"><label className="label" htmlFor={`${id}-t`}>Title</label><input id={`${id}-t`} className="input" value={f.title} maxLength={SHARED_ISSUE_LIMITS.titleChars} onChange={(e) => setF({ ...f, title: e.target.value })} /></div>
    <div className="ckt-form-grid">
      <div className="field"><label className="label" htmlFor={`${id}-ty`}>Type</label><select id={`${id}-ty`} className="input" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value as IssueType })}>{ISSUE_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}</select></div>
      <div className="field"><label className="label" htmlFor={`${id}-p`}>Priority</label><select id={`${id}-p`} className="input" value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value as IssuePriority })}>{ISSUE_PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}</select></div>
      <div className="field"><label className="label" htmlFor={`${id}-v`}>Closing needs</label><select id={`${id}-v`} className="input" value={f.policy} onChange={(e) => setF({ ...f, policy: e.target.value as VerificationPolicy })}>{VERIFICATION_POLICIES.map((p) => <option key={p} value={p}>{p === 'check' ? 'A check with test evidence' : p === 'acceptance' ? 'Acceptance or a check' : 'A reported fix'}</option>)}</select></div>
    </div>
    <p className="faint tiny">{POLICY_WORDS[f.policy]}</p>
    <div className="field"><label className="label" htmlFor={`${id}-d`}>Description</label><textarea id={`${id}-d`} className="textarea" rows={5} value={f.description} maxLength={SHARED_ISSUE_LIMITS.descriptionChars} onChange={(e) => setF({ ...f, description: e.target.value })} /></div>
    <div className="field"><label className="label" htmlFor={`${id}-c`}>Acceptance criteria, one per line</label><textarea id={`${id}-c`} className="textarea" rows={4} value={f.criteria} onChange={(e) => setF({ ...f, criteria: e.target.value })} /></div>
    <div className="ckt-form-grid">
      <fieldset className="ckt-fieldset"><legend className="label">Owners</legend>{people.filter((p) => p.status === 'active').length ? <div className="ckt-pick-list">{people.filter((p) => p.status === 'active').map((p) => <label key={p.personId} className="ckt-check"><input type="checkbox" checked={f.owners.includes(p.personId)} onChange={(e) => setF({ ...f, owners: e.target.checked ? [...f.owners, p.personId] : f.owners.filter((x) => x !== p.personId) })} /> {p.label ?? shortId(p.personId)}{p.you ? ' (you)' : ''} <span className="faint">{shortId(p.personId)}</span></label>)}</div> : <p className="faint tiny">Members are not listed here yet.</p>}</fieldset>
      <fieldset className="ckt-fieldset"><legend className="label">Depends on</legend>{issues.length ? <div className="ckt-pick-list">{issues.slice(0, 60).map((x) => <label key={x.issueId} className="ckt-check"><input type="checkbox" checked={f.dependsOn.includes(x.issueId)} onChange={(e) => setF({ ...f, dependsOn: e.target.checked ? [...f.dependsOn, x.issueId] : f.dependsOn.filter((d) => d !== x.issueId) })} /> {x.title}</label>)}</div> : <p className="faint tiny">No other issue to depend on.</p>}</fieldset>
    </div>
  </>;
}

function NewIssueDialog({ projectId, scopes, me, onClose }: { projectId: string; scopes: ReadonlyArray<{ id: string; label: string; restricted: boolean }>; me: Me; onClose: () => void }) {
  const all = useShared(issuesQuery(projectId)).data?.issues ?? [];
  const [f, setF] = useState<FieldsForm>({ title: '', description: '', type: 'bug', priority: 'medium', criteria: '', policy: 'check', owners: [], dependsOn: [] });
  const [scopeId, setScopeId] = useState('project');
  const [status, setStatus] = useState<IssueStatus>('backlog');
  const act = useAction();
  const key = useRef(newRequestKey());
  const id = useId();
  const done = act.outcome?.kind === 'done';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act.run('create', () => workApi.createIssue(projectId, {
      scopeId, status, title: f.title.trim(), description: f.description, type: f.type, priority: f.priority, criteria: f.criteria.split('\n').map((c) => c.trim()).filter(Boolean),
      owners: f.owners.map((personId) => ({ kind: 'person' as const, personId })), dependsOn: f.dependsOn, links: [], policy: f.policy, requestKey: key.current,
    }), (r) => { refreshProject(projectId); return { kind: 'done', durability: r.durability }; });
  };
  return <Modal title="New shared issue" size="wide" onClose={onClose} footer={<><button className="btn sm ghost" onClick={onClose}>{done ? 'Close' : 'Cancel'}</button>{done ? null : <button className="btn sm primary" type="submit" form={`${id}-f`} disabled={!f.title.trim() || !!act.busy}>{act.busy ? 'Sending…' : 'Open the issue'}</button>}</>}>
    <form id={`${id}-f`} className="ckt-form" onSubmit={submit}>
      <p className="faint">Everyone who may see the scope you choose sees the issue, its owners and its evidence.</p>
      <div className="ckt-form-grid">
        <ScopeField id={`${id}-s`} scopes={scopes} value={scopeId} onChange={setScopeId} />
        <div className="field"><label className="label" htmlFor={`${id}-st`}>Starts in</label><select id={`${id}-st`} className="input" value={status} onChange={(e) => setStatus(e.target.value as IssueStatus)}>{OPEN_STATUSES.map((s) => <option key={s} value={s}>{statusWords(s)}</option>)}</select></div>
      </div>
      <IssueFieldsEditor f={f} setF={setF} people={me.detail?.people ?? []} issues={all} />
      <Outcome outcome={act.outcome} />
    </form>
  </Modal>;
}
