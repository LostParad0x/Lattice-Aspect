import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, CheckCircle2, Hammer, Link2, Paperclip, PencilLine, Plus, RefreshCw, RotateCcw, ShieldCheck, TextQuote } from 'lucide-react';
import { ISSUE_STATUSES, OPEN_STATUSES, parseIssueKey, verifiedStrongly, type EvidenceRecord, type IssueDetail, type IssueLink, type IssuePriority, type IssueStatus, type IssueTaskView, type IssueType } from '@shared/issues';
import type { TeamTask } from '@shared/teams';
import { AttachButton, useDropZone } from '../attachments/Attachments';
import { useApp } from '../store';
import { dock } from '../workspaces/dock';
import { teamsApi } from '../teams/teams-api';
import { managedApi } from '../agents/managed-api';
import { issuesApi, newRequestKey } from './api';
import { useIssueDraft } from './issue-form-draft';
import { changedFields, conflictOf, conflictRows, fieldsOf, reapply, updateFor, type EditFields } from './edit';
import { useIssueDetail, useTeams, useVersions } from './data';
import { AttemptsSection, AvailabilitySection, ConflictView, EvidenceList, HistoryList, LabelsRow, LinkedWork, VerificationSection } from './DetailSections';
import { TransitionForm, type TransitionTarget } from './Transition';
import { ReportFixForm, SourceForm } from './ResolutionForms';
import { PriorityMark, TypeMark } from './Triage';
import { WorkOnThis } from './WorkOnThis';
import { openIssue, openRelease } from './open';
import { moveIsPlain, nextAction, PRIORITIES, PRIORITY_LABEL, statusLabel, TYPE_LABEL, TYPES } from './view';

/**
 * One issue (2026-11-19, package B1): what is wrong and what "fixed" means, where the fix stands (verification, builds,
 * what each instance runs), the work and evidence behind it, and the next useful action. Every edit names the revision it
 * started from; a stale one shows the record as it is now beside the person's text and waits for their choice.
 */

type Sheet = { kind: 'transition'; target: TransitionTarget } | { kind: 'work' } | { kind: 'verify'; mode: 'acceptance' | 'waiver' | 'rejection' } | { kind: 'link-task' } | { kind: 'link-issue' } | { kind: 'text-evidence' } | { kind: 'edit'; part: 'problem' | 'release' } | { kind: 'report' } | { kind: 'source' };

export function IssueDetailView({ projectId, issueId, visible, panelId, onBack, setTitle, narrowBack }: { projectId: string; issueId: string; visible: boolean; panelId: string; onBack: () => void; setTitle: (t: string) => void; narrowBack: boolean }) {
  const state = useIssueDetail(projectId, issueId, visible);
  const d = state.detail;
  useEffect(() => { if (d) setTitle(`${d.key} · ${d.issue.title}`.slice(0, 60)); }, [d?.key, d?.issue.title]); // eslint-disable-line react-hooks/exhaustive-deps
  if (state.missing) return <div className="sw-panel-unavailable"><p>This issue wasn't found. It may belong to an archived project, or the link is from another PC.</p><button className="btn sm" onClick={onBack}>Back to the issues</button></div>;
  if (!d) return state.error ? <div className="sw-panel-unavailable" role="alert"><p>{state.error}</p><button className="btn sm" onClick={state.reload}>Try again</button></div> : <div className="sw-panel-loading pulse" role="status">Opening the issue…</div>;
  return <DetailBody key={JSON.stringify([d.issue.projectId, d.issue.id])} detail={d} adopt={state.adopt} reload={state.reload} visible={visible} panelId={panelId} onBack={onBack} narrowBack={narrowBack} />;
}

function DetailBody({ detail: d, adopt, reload, visible, panelId, onBack, narrowBack }: { detail: IssueDetail; adopt: (d: IssueDetail) => void; reload: () => void; visible: boolean; panelId: string; onBack: () => void; narrowBack: boolean }) {
  const { issue } = d;
  const toast = useApp((s) => s.toast);
  const ask = useApp((s) => s.ask);
  const root = useRef<HTMLDivElement>(null);
  const [sheet, setSheet] = useState<Sheet>();
  const [busy, setBusy] = useState(false);
  const [metaConflict, setMetaConflict] = useState<{ patch: Record<string, unknown>; current: IssueDetail }>();
  const [more, setMore] = useState<Record<string, string>>({});
  const [activity, setActivity] = useState<Array<{ id: string; at: string; text: string }>>();
  const teams = useTeams(sheet?.kind === 'work' || sheet?.kind === 'link-task');
  const versions = useVersions(issue.projectId, visible);
  const next = nextAction(d);
  const doc = () => root.current?.ownerDocument;

  const run = async (fn: () => Promise<IssueDetail | void>) => {
    setBusy(true);
    try { const r = await fn(); if (r) adopt(r); return r; }
    catch (e) { toast((e as Error).message, 'warn'); return undefined; }
    finally { setBusy(false); }
  };
  /** A small metadata change (type, priority, target version): a conflict shows the record now and asks before applying. */
  const meta = async (patch: Record<string, unknown>, revision = issue.revision) => {
    setBusy(true);
    try { adopt(await issuesApi.update(issue.projectId, issue.id, { expectedRevision: revision, ...patch })); setMetaConflict(undefined); }
    catch (e) { const cur = conflictOf(e); if (cur) { setMetaConflict({ patch, current: cur }); adopt(cur); } else toast((e as Error).message, 'warn'); }
    finally { setBusy(false); }
  };
  const move = (to: IssueStatus) => {
    if (to === issue.status) return;
    if (moveIsPlain(issue.status, to)) void run(() => issuesApi.transition(issue.projectId, issue.id, { expectedRevision: issue.revision, to }).catch((e) => { const cur = conflictOf(e); if (cur) { adopt(cur); throw new Error(`${d.key} changed elsewhere (now ${statusLabel(cur.issue.status)}). Nothing was moved; look again and move it if it still should.`); } throw e; }));
    else setSheet({ kind: 'transition', target: { projectId: issue.projectId, issueId: issue.id, key: d.key, from: issue.status, to, revision: issue.revision, verifiedStrongly: verifiedStrongly(d.verification) } });
  };
  const unlink = async (l: IssueLink) => {
    const r = await ask({ title: `Unlink ${l.kind === 'task' ? `T${l.summary.number ?? ''} ${l.summary.title}` : l.summary.note ?? 'this'}?`, message: 'Only the link is removed (it stays in the issue’s history). The task or issue itself is not changed.', confirmLabel: 'Unlink', doc: doc() });
    if (r.ok) void run(() => issuesApi.unlink(issue.projectId, issue.id, l.id, issue.revision));
  };
  const removeEvidence = async (e: EvidenceRecord) => {
    const r = await ask({ title: `Remove “${e.name}”?`, message: 'Its bytes are deleted when no other issue holds them. A tombstone stays with who, when and why.', input: { label: 'Why', required: true }, confirmLabel: 'Remove', danger: true, doc: doc() });
    if (r.ok && r.value) void run(() => issuesApi.removeEvidence(issue.projectId, issue.id, e.id, r.value!));
  };
  const readMore = async (e: EvidenceRecord) => {
    try { const r = await issuesApi.excerpt(issue.projectId, issue.id, e.id, { max: 20_000 }); setMore((m) => ({ ...m, [e.id]: r.text })); } catch (err) { toast((err as Error).message, 'warn'); }
  };
  const upload = async (files: File[]) => {
    for (const f of files) {
      const key = newRequestKey();
      try { await issuesApi.upload(issue.projectId, issue.id, f, f.name, key).done; }
      catch (e) { toast(`“${f.name}” did not upload: ${(e as Error).message}`, 'warn'); }
    }
    reload();
  };
  const drop = useDropZone((files) => void upload(files), busy);
  const openTask = (t: IssueTaskView) => dock.open('team', { teamId: t.teamId, view: 'tasks' }, { from: panelId });
  const openConversation = (l: IssueLink) => {
    if (l.ref.roomId) dock.open('shared-conversation', { roomId: l.ref.roomId }, { from: panelId });
    // an observed session (G1) opens by its key, which is its provider and session id
    else if (l.ref.sessionId && l.ref.provider) dock.open('conversation', { sessionKey: `${l.ref.provider}:${l.ref.sessionId}` }, { from: panelId });
    // a managed conversation opens by its session key, which names its runtime: read once, on the click
    else if (l.ref.sessionId) void managedApi.snapshot(l.ref.sessionId).then((s) => dock.open('conversation', { sessionKey: s.session.key, title: s.session.title }, { from: panelId })).catch((e) => toast((e as Error).message, 'warn'));
  };
  const loadActivity = async () => {
    try { const r = await issuesApi.activity(issue.projectId, issue.id, { limit: 50 }); setActivity(r.events.map((e) => ({ id: e.id, at: e.at, text: e.text }))); } catch (e) { toast((e as Error).message, 'warn'); }
  };

  const nextButton = (() => {
    switch (next.kind) {
      case 'triage': return <button className="btn sm primary" disabled={busy} onClick={() => move('ready')}>Move to Ready</button>;
      case 'criteria': return <button className="btn sm primary" onClick={() => setSheet({ kind: 'edit', part: 'problem' })}><PencilLine size={12} /> Write criteria</button>;
      case 'work': return <button className="btn sm primary" onClick={() => setSheet({ kind: 'work' })}><Hammer size={12} /> Work on this…</button>;
      case 'verify': return <button className="btn sm primary" onClick={() => setSheet({ kind: 'verify', mode: 'acceptance' })}><ShieldCheck size={12} /> Record your acceptance…</button>;
      case 'failed': return <button className="btn sm primary" onClick={() => setSheet({ kind: 'work' })}><Hammer size={12} /> Work on this again…</button>;
      case 'close': return <button className="btn sm primary" onClick={() => move('closed')}><CheckCircle2 size={12} /> Close as resolved…</button>;
      case 'build': return <><button className="btn sm primary" onClick={() => openRelease(issue.projectId, {}, { from: panelId })}>Open Releases</button><button className="btn sm" onClick={() => move('closed')}>Close now…</button></>;
      case 'reopen': return <button className="btn sm" onClick={() => move('inbox')}><RotateCcw size={12} /> Reopen…</button>;
      default: return null;
    }
  })();

  return (
    <div className="is-detail" ref={root} {...drop.handlers}>
      <header className="is-d-head">
        {narrowBack ? <button className="sw-icon-btn is-back" onClick={onBack} aria-label="Back to the issues" title="Back to the issues"><ArrowLeft size={14} /></button> : null}
        <span className="is-d-key" title={d.aliases.length ? `Also: ${d.aliases.join(', ')}` : undefined}>{d.key}</span>
        <h3 className="is-d-title">{issue.title}</h3>
        <span className="grow" />
        <button className="sw-icon-btn" onClick={reload} aria-label="Read the issue again" title="Read again"><RefreshCw size={13} /></button>
      </header>
      <div className="is-d-scroll">
        <div className="is-d-meta">
          <label className="is-status-pick"><span className="sr-only">Status</span>
            <select value={issue.status} disabled={busy} onChange={(e) => move(e.target.value as IssueStatus)} aria-label={`Status: ${statusLabel(issue.status)}. Change it`}>
              {ISSUE_STATUSES.map((s) => <option key={s} value={s}>{statusLabel(s)}</option>)}
            </select>
          </label>
          <TypeMark type={issue.type} />
          <PriorityMark priority={issue.priority} />
          <span className="is-proj" title="Project">{d.projectName}{d.registered ? '' : ' (not registered)'}</span>
          {issue.statusReason ? <span className="faint is-reason">{issue.statusReason.text}</span> : null}
        </div>
        <LabelsRow labels={d.labels} />
        <div className={`is-next k-${next.kind}`} role="note" aria-label="Next step">
          <span className="is-next-text">{next.text}</span>
          <span className="is-next-act">{nextButton}</span>
        </div>
        {metaConflict ? (
          <div className="sw-banner warn" role="alert">
            <span className="grow">{d.key} changed elsewhere before your change arrived (now revision {metaConflict.current.issue.revision}). Nothing was saved. This is how it looks now.</span>
            <button className="btn sm" onClick={() => void meta(metaConflict.patch, metaConflict.current.issue.revision)}>Apply my change again</button>
            <button className="btn sm ghost" onClick={() => setMetaConflict(undefined)}>Leave it</button>
          </div>
        ) : null}
        {sheet?.kind === 'transition' ? <TransitionForm target={sheet.target} onCancel={() => setSheet(undefined)} onDone={(r) => { adopt(r); setSheet(undefined); }} /> : null}
        {sheet?.kind === 'work' ? <WorkOnThis detail={d} teams={teams} onCancel={() => setSheet(undefined)} onDone={(r) => adopt(r)} onOpenTeam={(teamId) => { dock.open('team', { teamId, view: 'tasks' }, { from: panelId }); setSheet(undefined); }} /> : null}
        {sheet?.kind === 'verify' ? <VerifyForm key={sheet.mode} detail={d} mode={sheet.mode} onCancel={() => setSheet(undefined)} onDone={(r) => { adopt(r); setSheet(undefined); }} /> : null}

        <div className="is-d-cols">
          <div className="is-d-main">
            {sheet?.kind === 'edit' ? <EditForm key={sheet.part} detail={d} part={sheet.part} adopt={adopt} onClose={() => setSheet(undefined)} /> : (
              <>
                <section className="is-sec" aria-labelledby="is-pr-h">
                  <div className="is-sec-head"><h4 id="is-pr-h">Problem</h4><button className="btn sm ghost" onClick={() => setSheet({ kind: 'edit', part: 'problem' })}><PencilLine size={12} /> Edit</button></div>
                  {issue.description ? <p className="is-prose">{issue.description}</p> : <p className="faint">No description.</p>}
                  {issue.details.expected || issue.details.actual ? (
                    <div className="is-ea">
                      <div><span className="is-k">Expected</span><p className="is-prose">{issue.details.expected || <span className="faint">not written</span>}</p></div>
                      <div><span className="is-k">Actual</span><p className="is-prose">{issue.details.actual || <span className="faint">not written</span>}</p></div>
                    </div>
                  ) : null}
                  {issue.details.repro ? <><span className="is-k">Steps to reproduce</span><pre className="is-prose is-repro">{issue.details.repro}</pre></> : null}
                  <span className="is-k">Acceptance criteria</span>
                  {issue.details.acceptance.length ? <ul className="is-criteria">{issue.details.acceptance.map((c, i) => <li key={i}>{c}</li>)}</ul> : <p className="faint">None yet: say what “fixed” means.</p>}
                  {issue.affected ? <p className="faint">Affected: {[issue.affected.buildLabel ?? issue.affected.buildId, issue.affected.environment, issue.affected.instanceId].filter(Boolean).join(' · ')}</p> : null}
                </section>
                <section className="is-sec" aria-labelledby="is-rn-h">
                  <div className="is-sec-head"><h4 id="is-rn-h">Release note</h4><button className="btn sm ghost" onClick={() => setSheet({ kind: 'edit', part: 'release' })}><PencilLine size={12} /> Edit</button></div>
                  {issue.releaseNote ? <p className="is-prose">{issue.releaseNote}</p> : <p className="faint">No release-note text yet. It is what people read in the notes, apart from the technical resolution.</p>}
                  {issue.technicalResolution ? <><span className="is-k">Technical resolution</span><p className="is-prose">{issue.technicalResolution}</p></> : null}
                </section>
              </>
            )}
            <VerificationSection v={d.verification} />
            <div className="is-actions-row">
              <button className="btn sm" onClick={() => setSheet({ kind: 'verify', mode: 'acceptance' })}><ShieldCheck size={12} /> Accept…</button>
              <button className="btn sm ghost" onClick={() => setSheet({ kind: 'verify', mode: 'waiver' })}>Waive the check…</button>
              <button className="btn sm ghost" onClick={() => setSheet({ kind: 'verify', mode: 'rejection' })}>It does not work…</button>
            </div>
            <AvailabilitySection detail={d} onBuild={(buildId) => openRelease(issue.projectId, { buildRef: buildId }, { from: panelId })} />
            <AttemptsSection issue={issue} />
            {/* G1: the owner's own structured report, and the current attempt's source (assignment section 4) */}
            <div className="is-actions-row">
              {OPEN_STATUSES.includes(issue.status) ? <button className="btn sm ghost" onClick={() => setSheet({ kind: 'report' })}><Hammer size={12} /> Report a fix…</button> : null}
              {issue.currentAttemptId ? <button className="btn sm ghost" onClick={() => setSheet({ kind: 'source' })}>Set the source…</button> : null}
            </div>
            {sheet?.kind === 'report' ? <ReportFixForm detail={d} onCancel={() => setSheet(undefined)} onDone={(r) => { adopt(r); setSheet(undefined); }} /> : null}
            {sheet?.kind === 'source' ? <SourceForm detail={d} onCancel={() => setSheet(undefined)} onDone={(r) => { adopt(r); setSheet(undefined); }} /> : null}
          </div>
          <aside className="is-d-side">
            <section className="is-sec">
              <h4>Details</h4>
              <label className="is-field"><span>Type</span><select className="select" value={issue.type} disabled={busy} onChange={(e) => void meta({ type: e.target.value as IssueType })}>{TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}</select></label>
              <label className="is-field"><span>Priority</span><select className="select" value={issue.priority} disabled={busy} onChange={(e) => void meta({ priority: e.target.value as IssuePriority })}>{PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}</select></label>
              <label className="is-field"><span>Target version</span><select className="select" value={issue.targetVersionId ?? ''} disabled={busy} onChange={(e) => void meta({ targetVersionId: e.target.value || null })}><option value="">None</option>{versions.map((v) => <option key={v.id} value={v.id}>{v.label}{v.state !== 'planning' ? ` (${v.state})` : ''}</option>)}{d.targetVersion && !versions.some((v) => v.id === d.targetVersion!.id) ? <option value={d.targetVersion.id}>{d.targetVersion.label}</option> : null}</select></label>
              {d.targetVersion ? <button className="is-link" onClick={() => openRelease(issue.projectId, { versionId: d.targetVersion!.id }, { from: panelId })}>Open version {d.targetVersion.label} in Releases</button> : null}
            </section>
            <section className="is-sec" aria-labelledby="is-lw-h">
              <div className="is-sec-head"><h4 id="is-lw-h">Linked work</h4><button className="btn sm ghost" onClick={() => setSheet({ kind: 'work' })}><Hammer size={12} /> Work on this…</button></div>
              <LinkedWork issue={issue} tasks={d.tasks} onTask={openTask} onIssue={(p, id, key) => openIssue(p, id, { ...(key ? { key } : {}), from: panelId })} onConversation={openConversation} onUnlink={(l) => void unlink(l)} />
              <div className="is-actions-row">
                <button className="btn sm ghost" onClick={() => setSheet({ kind: 'link-task' })}><Link2 size={12} /> Link a task…</button>
                <button className="btn sm ghost" onClick={() => setSheet({ kind: 'link-issue' })}><Link2 size={12} /> Link an issue…</button>
              </div>
              {sheet?.kind === 'link-task' ? <LinkTask detail={d} teams={teams} onCancel={() => setSheet(undefined)} onDone={(r) => { adopt(r); setSheet(undefined); }} /> : null}
              {sheet?.kind === 'link-issue' ? <LinkIssue detail={d} onCancel={() => setSheet(undefined)} onDone={(r) => { adopt(r); setSheet(undefined); }} /> : null}
            </section>
            <section className={`is-sec is-ev-sec${drop.dragging ? ' dragging' : ''}`} aria-labelledby="is-ev-h">
              <div className="is-sec-head"><h4 id="is-ev-h">Evidence <span className="faint">{issue.evidence.filter((e) => !e.removed).length}</span></h4><AttachButton onFiles={(f) => void upload(f)} disabled={busy} /><button className="sw-icon-btn" onClick={() => setSheet({ kind: 'text-evidence' })} aria-label="Add a text excerpt" title="Add a text excerpt (test output, a log)"><TextQuote size={13} /></button></div>
              {sheet?.kind === 'text-evidence' ? <TextEvidence detail={d} onCancel={() => setSheet(undefined)} onDone={() => { reload(); setSheet(undefined); }} /> : null}
              <EvidenceList projectId={issue.projectId} issueId={issue.id} evidence={issue.evidence} onRemove={(e) => void removeEvidence(e)} onMore={(e) => void readMore(e)} more={more} />
              <p className="faint is-drop-hint"><Paperclip size={11} aria-hidden /> Drop files or paste a screenshot anywhere on this issue.</p>
            </section>
            <section className="is-sec">
              <h4>History</h4>
              <HistoryList issue={issue} />
              {activity ? <ul className="is-activity">{activity.map((a) => <li key={a.id}><span>{a.text}</span></li>)}</ul> : <button className="btn sm ghost" onClick={() => void loadActivity()}><Plus size={12} /> Show activity</button>}
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}

/** Editing the problem or the release note, against the revision it opened at; a conflict shows both and waits. */
function EditForm({ detail, part, adopt, onClose }: { detail: IssueDetail; part: 'problem' | 'release'; adopt: (d: IssueDetail) => void; onClose: () => void }) {
  const draft = useIssueDraft(detail.issue, part, fieldsOf(detail.issue));
  const mine = draft.fields;
  const base = { fields: draft.base, revision: draft.revision };
  const [conflict, setConflict] = useState<IssueDetail>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const changed = changedFields(base.fields, mine);
  const set = (k: keyof EditFields) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => draft.edit({ [k]: e.target.value });
  const save = async (input = updateFor(mine, changed, base.revision)) => {
    const release = draft.retain();
    setBusy(true); setError(undefined);
    try { adopt(await issuesApi.update(detail.issue.projectId, detail.issue.id, input)); if (draft.clear()) onClose(); }
    catch (e) { const cur = conflictOf(e); if (cur) setConflict(cur); else setError((e as Error).message); }
    finally { release(); setBusy(false); }
  };
  if (draft.waiting) return draft.waiting;
  const elsewhere = detail.issue.revision !== base.revision && !conflict;
  return (
    <form className="is-sec is-edit" onSubmit={(e) => { e.preventDefault(); if (changed.length) void save(); }} aria-label={part === 'problem' ? 'Edit the problem' : 'Edit the release note'}>
      <h4>{part === 'problem' ? 'Edit the problem' : 'Edit the release note'}</h4>
      {draft.notice}
      {elsewhere ? <p className="is-warn-line" role="status">Changed elsewhere since you started (now revision {detail.issue.revision}). Saving will show what differs first.</p> : null}
      {part === 'problem' ? (
        <>
          <label className="is-field"><span>Title</span><input value={mine.title} maxLength={200} onChange={set('title')} required /></label>
          <label className="is-field"><span>Problem</span><textarea rows={4} value={mine.description} maxLength={20000} onChange={set('description')} /></label>
          <div className="is-ea">
            <label className="is-field"><span>Expected</span><textarea rows={3} value={mine.expected} maxLength={8000} onChange={set('expected')} /></label>
            <label className="is-field"><span>Actual</span><textarea rows={3} value={mine.actual} maxLength={8000} onChange={set('actual')} /></label>
          </div>
          <label className="is-field"><span>Steps to reproduce</span><textarea rows={3} value={mine.repro} maxLength={8000} onChange={set('repro')} /></label>
          <label className="is-field"><span>Acceptance criteria · one per line</span><textarea rows={3} value={mine.acceptance} onChange={set('acceptance')} placeholder="Filing an issue twice after a timeout makes one issue" /></label>
        </>
      ) : (
        <>
          <label className="is-field"><span>Release note · what people read</span><textarea rows={3} value={mine.releaseNote} maxLength={2000} onChange={set('releaseNote')} /></label>
          <label className="is-field"><span>Technical resolution · for the record</span><textarea rows={4} value={mine.technicalResolution} maxLength={8000} onChange={set('technicalResolution')} /></label>
        </>
      )}
      {conflict ? <ConflictView rows={conflictRows(base.fields, mine, conflict.issue)} current={conflict.issue} busy={busy} onReapply={() => void save(reapply(base.fields, mine, conflict.issue))} onDiscard={() => { adopt(conflict); draft.clear(); onClose(); }} /> : null}
      {error ? <p className="err" role="alert">{error}</p> : null}
      {!conflict ? <div className="is-sheet-foot"><button type="submit" className="btn sm primary" disabled={busy || !changed.length}>Save</button><button type="button" className="btn sm ghost" disabled={busy} onClick={() => { draft.clear(); onClose(); }}>{draft.cancelLabel}</button><span className="grow" /><span className="faint">{changed.length ? `${changed.length} field${changed.length === 1 ? '' : 's'} changed` : 'Nothing changed yet'}</span></div> : null}
    </form>
  );
}

/** The owner's acceptance, waiver or rejection, with its scope: stored as Owner accepted, never as an observed check. */
function VerifyForm({ detail, mode, onDone, onCancel }: { detail: IssueDetail; mode: 'acceptance' | 'waiver' | 'rejection'; onDone: (d: IssueDetail) => void; onCancel: () => void }) {
  const draft = useIssueDraft(detail.issue, mode, { scope: '', note: '' });
  const { scope, note } = draft.fields;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const key = useRef(newRequestKey());
  const send = async (revision = detail.issue.revision) => {
    const release = draft.retain();
    setBusy(true); setError(undefined);
    try {
      const r = await issuesApi.verify(detail.issue.projectId, detail.issue.id, { expectedRevision: revision, idempotencyKey: key.current, kind: mode === 'waiver' ? 'waiver' : 'acceptance', method: mode === 'waiver' ? 'Check waived by the owner' : mode === 'rejection' ? 'The owner found it does not work' : 'Accepted by the owner', scope: scope.trim(), result: mode === 'rejection' ? 'failed' : 'passed', ...(note.trim() ? { summary: note.trim() } : {}) });
      if (draft.clear()) onDone(r.detail);
    } catch (e) {
      const cur = conflictOf(e);
      if (cur && cur.issue.revision !== revision) { key.current = newRequestKey(); await send(cur.issue.revision); return; }
      setError((e as Error).message);
    } finally { release(); setBusy(false); }
  };
  if (draft.waiting) return draft.waiting;
  const title = mode === 'waiver' ? `Waive the check on ${detail.key}` : mode === 'rejection' ? `Record that ${detail.key} does not work` : `Accept ${detail.key}`;
  return (
    <form className="is-sheet" aria-label={title} onSubmit={(e) => { e.preventDefault(); if (scope.trim()) void send(); }}>
      <h4>{title}</h4>
      {draft.notice}
      <p className="faint">{mode === 'waiver' ? 'A waiver is kept as a waiver: it lets the issue close, and is never shown as a passed check.' : mode === 'rejection' ? 'Kept as your finding (Owner accepted, failed). It does not start anything.' : 'Kept as Owner accepted, for the current attempt and its source. It is not an observed check.'}</p>
      <label className="is-field"><span>Scope: what you looked at</span><input value={scope} maxLength={2000} onChange={(e) => draft.edit({ scope: e.target.value })} required autoFocus placeholder="Tried it in the desktop app, build B105" /></label>
      <label className="is-field"><span>Note <i className="faint">optional</i></span><textarea rows={2} value={note} maxLength={4000} onChange={(e) => draft.edit({ note: e.target.value })} /></label>
      {error ? <p className="err" role="alert">{error}</p> : null}
      <div className="is-sheet-foot"><button type="submit" className="btn sm primary" disabled={busy || !scope.trim()}>{mode === 'waiver' ? 'Waive' : mode === 'rejection' ? 'Record it' : 'Accept'}</button><button type="button" className="btn sm ghost" disabled={busy} onClick={() => { draft.clear(); onCancel(); }}>{draft.cancelLabel}</button></div>
    </form>
  );
}

/** Linking an existing task: a team, then one of its tasks. Linking starts nothing. */
function LinkTask({ detail, teams, onDone, onCancel }: { detail: IssueDetail; teams: Array<{ id: string; name: string; projectId?: string; archivedAt?: string }>; onDone: (d: IssueDetail) => void; onCancel: () => void }) {
  const live = teams.filter((t) => !t.archivedAt);
  const [teamId, setTeamId] = useState(live.find((t) => t.projectId === detail.issue.projectId)?.id ?? '');
  const [tasks, setTasks] = useState<TeamTask[]>();
  const [taskId, setTaskId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!teamId) { setTasks(undefined); return; }
    let on = true;
    teamsApi.snapshot(teamId).then((s) => on && setTasks(s.tasks)).catch((e) => on && setError((e as Error).message));
    return () => { on = false; };
  }, [teamId]);
  const linked = new Set(detail.tasks.map((t) => t.taskId));
  const send = async (revision = detail.issue.revision): Promise<void> => {
    setBusy(true); setError(undefined);
    try { onDone(await issuesApi.link(detail.issue.projectId, detail.issue.id, { kind: 'task', expectedRevision: revision, teamId, taskId })); }
    catch (e) { const cur = conflictOf(e); if (cur && cur.issue.revision !== revision) { await send(cur.issue.revision); return; } setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <form className="is-sheet" aria-label="Link a task" onSubmit={(e) => { e.preventDefault(); if (taskId) void send(); }}>
      <label className="is-field"><span>Team</span><select className="select" value={teamId} onChange={(e) => { setTeamId(e.target.value); setTaskId(''); }}><option value="">Choose a team</option>{live.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
      {tasks ? <label className="is-field"><span>Task</span><select className="select" value={taskId} onChange={(e) => setTaskId(e.target.value)}><option value="">Choose a task</option>{tasks.filter((t) => !linked.has(t.id)).map((t) => <option key={t.id} value={t.id}>T{t.number} {t.title} · {t.status}</option>)}</select></label> : null}
      {error ? <p className="err" role="alert">{error}</p> : null}
      <div className="is-sheet-foot"><button type="submit" className="btn sm primary" disabled={busy || !taskId}>Link the task</button><button type="button" className="btn sm ghost" onClick={onCancel}>Cancel</button><span className="grow" /><span className="faint">Linking starts nothing.</span></div>
    </form>
  );
}

/** Linking another issue by its key, with how it relates. */
function LinkIssue({ detail, onDone, onCancel }: { detail: IssueDetail; onDone: (d: IssueDetail) => void; onCancel: () => void }) {
  const draft = useIssueDraft(detail.issue, 'link', { key: '', relation: 'related' });
  const { key } = draft.fields;
  const relation = (['blocks', 'blocked-by', 'regression-of'] as const).find(r => r === draft.fields.relation) ?? 'related';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const send = async () => {
    const release = draft.retain();
    setBusy(true); setError(undefined);
    try {
      const other = await issuesApi.byKey(key.trim().toUpperCase());
      const linked = await issuesApi.link(detail.issue.projectId, detail.issue.id, { kind: 'issue', expectedRevision: detail.issue.revision, issueId: other.issue.id, projectId: other.issue.projectId, relation });
      if (draft.clear()) onDone(linked);
    } catch (e) { setError(conflictOf(e) ? `${detail.key} changed somewhere else, so nothing was linked. Try again.` : (e as Error).message); }
    finally { release(); setBusy(false); }
  };
  if (draft.waiting) return draft.waiting;
  return (
    <form className="is-sheet" aria-label="Link an issue" onSubmit={(e) => { e.preventDefault(); if (parseIssueKey(key)) void send(); }}>
      {draft.notice}
      <div className="is-cap-row">
        <label className="is-field"><span>Its key</span><input value={key} onChange={(e) => draft.edit({ key: e.target.value })} placeholder="AOS-12" aria-invalid={!!key && !parseIssueKey(key)} /></label>
        <label className="is-field"><span>Relation</span><select className="select" value={relation} onChange={(e) => draft.edit({ relation: e.target.value })}><option value="related">Related to</option><option value="blocks">Blocks</option><option value="blocked-by">Blocked by</option><option value="regression-of">Regression of</option></select></label>
      </div>
      <p className="faint">To close this one as a duplicate, move it to Closed and choose “a duplicate”.</p>
      {error ? <p className="err" role="alert">{error}</p> : null}
      <div className="is-sheet-foot"><button type="submit" className="btn sm primary" disabled={busy || !parseIssueKey(key)}>Link</button><button type="button" className="btn sm ghost" disabled={busy} onClick={() => { draft.clear(); onCancel(); }}>{draft.cancelLabel}</button></div>
    </form>
  );
}

/** A text excerpt as evidence (test output, a log), bounded by the service. */
function TextEvidence({ detail, onDone, onCancel }: { detail: IssueDetail; onDone: () => void; onCancel: () => void }) {
  const draft = useIssueDraft(detail.issue, 'evidence', { kind: 'test-output', name: '', text: '' });
  const { name, text } = draft.fields;
  const kind = (['log-excerpt', 'message-excerpt'] as const).find(k => k === draft.fields.kind) ?? 'test-output';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const key = useRef(newRequestKey());
  const send = async () => {
    const release = draft.retain();
    setBusy(true); setError(undefined);
    try { await issuesApi.evidenceText(detail.issue.projectId, detail.issue.id, { idempotencyKey: key.current, kind, name: name.trim(), text }); if (draft.clear()) onDone(); }
    catch (e) { setError((e as Error).message); } finally { release(); setBusy(false); }
  };
  if (draft.waiting) return draft.waiting;
  return (
    <form className="is-sheet" aria-label="Add a text excerpt" onSubmit={(e) => { e.preventDefault(); if (name.trim() && text) void send(); }}>
      {draft.notice}
      <div className="is-cap-row">
        <label className="is-field"><span>Kind</span><select className="select" value={kind} onChange={(e) => draft.edit({ kind: e.target.value })}><option value="test-output">Test output</option><option value="log-excerpt">Log excerpt</option><option value="message-excerpt">Message excerpt</option></select></label>
        <label className="is-field"><span>Name</span><input value={name} maxLength={120} onChange={(e) => draft.edit({ name: e.target.value })} placeholder="npm test output" /></label>
      </div>
      <label className="is-field"><span>Text <i className="faint">kept up to 20,000 characters</i></span><textarea rows={5} value={text} onChange={(e) => draft.edit({ text: e.target.value })} /></label>
      {error ? <p className="err" role="alert">{error}</p> : null}
      <div className="is-sheet-foot"><button type="submit" className="btn sm primary" disabled={busy || !name.trim() || !text}>Add</button><button type="button" className="btn sm ghost" disabled={busy} onClick={() => { draft.clear(); onCancel(); }}>{draft.cancelLabel}</button></div>
    </form>
  );
}
