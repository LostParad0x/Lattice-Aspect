import { useState } from 'react';
import { AlertTriangle, ChevronRight, Download, FileText, Image as ImageIcon, MessageSquare, Trash2, Undo2 } from 'lucide-react';
import {
  CERTAINTY_LABEL, currentAttempt, describeSource, FACT_PROVENANCE_LABEL, type AvailabilityView, type EvidenceRecord, type Issue, type IssueDetail, type IssueLink,
  type IssueTaskView, type ResolutionAttempt, type VerificationRecord, type VerificationView,
} from '@shared/issues';
import { evidenceUrl } from './api';
import type { ConflictRow } from './edit';
import { bytes, labelTone, PROVENANCE_MARK, provenanceWords, sourceFull, statusLabel, verificationLine, when } from './view';

/**
 * The issue detail's sections, drawn from an IssueDetail (2026-11-19, package B1). Pure: tests render them from fixture
 * records. Each label comes from the derived views the service applied (`detail.labels`, `detail.verification`,
 * `detail.availability`); provenance is said in words with its own mark, failed, stale and unverified records stay visible,
 * and exact hashes and receipts sit in an expandable section.
 */

/** The derived labels ("Fix reported", "Verification needed", "Included in build B105", …) as readable chips. */
export function LabelsRow({ labels }: { labels: readonly string[] }) {
  if (!labels.length) return null;
  return (
    <ul className="is-labels" aria-label="Where this issue stands">
      {labels.map((l) => <li key={l} className={`is-label t-${labelTone(l)}`}>{l}</li>)}
    </ul>
  );
}

export function ProvenanceTag({ p }: { p: VerificationRecord['provenance'] }) {
  const m = PROVENANCE_MARK[p];
  return <span className={`is-prov p-${m.tone}`}><span aria-hidden>{m.mark}</span> {provenanceWords(p)}</span>;
}

function VerificationRow({ v, state }: { v: VerificationRecord; state: 'applies' | 'stale' }) {
  const failed = v.result === 'failed';
  return (
    <li className={`is-ver${failed ? ' failed' : ''}${state === 'stale' ? ' stale' : ''}`}>
      <ProvenanceTag p={v.provenance} />
      <span className="is-ver-what">{verificationLine(v)}</span>
      {state === 'stale' ? <span className="is-flag f-stale">Stale: checked an earlier source</span> : null}
      {failed ? <span className="is-flag f-failed">Failed</span> : null}
      <span className="faint">{v.performer.label} · {when(v.at)}</span>
      {v.summary ? <span className="is-ver-sum">{v.summary}</span> : null}
    </li>
  );
}

/** Verification for the current attempt: the derived state, then every record that applies, then the stale ones. */
export function VerificationSection({ v }: { v: VerificationView }) {
  return (
    <section className="is-sec" aria-labelledby="is-ver-h">
      <h4 id="is-ver-h">Verification</h4>
      <p className={`is-ver-state v-${v.state}`} role="status">
        <span className="is-ver-word">{v.state === 'passed' ? 'Passed' : v.state === 'failed' ? 'Failed' : v.state === 'stale' ? 'Stale' : 'Unverified'}</span>
        {v.label}
        {v.provenance ? <> · <ProvenanceTag p={v.provenance} /></> : null}
      </p>
      {v.applicable.length ? <ul className="is-vers">{[...v.applicable].reverse().map((r) => <VerificationRow key={r.id} v={r} state="applies" />)}</ul> : <p className="faint">No verification record applies to the current fix.</p>}
      {v.stale.length ? (
        <details className="is-more">
          <summary>{v.stale.length} stale record{v.stale.length === 1 ? '' : 's'} (an earlier source)</summary>
          <ul className="is-vers">{[...v.stale].reverse().map((r) => <VerificationRow key={r.id} v={r} state="stale" />)}</ul>
        </details>
      ) : null}
    </section>
  );
}

/** Where the fix is: the builds that hold an attempt, and what each instance last reported, then the exact identities. */
export function AvailabilitySection({ detail, onBuild }: { detail: Pick<IssueDetail, 'availability' | 'issue'>; onBuild?: (buildId: string) => void }) {
  const a: AvailabilityView = detail.availability;
  const attempt = currentAttempt(detail.issue);
  return (
    <section className="is-sec" aria-labelledby="is-av-h">
      <h4 id="is-av-h">Builds and running state</h4>
      {a.builds.length ? (
        <ul className="is-builds">
          {a.builds.map((b) => (
            <li key={`${b.buildId}:${b.attemptId}`} className={`is-build c-${b.certainty}${b.current ? '' : ' earlier'}`}>
              {onBuild ? <button className="is-link" onClick={() => onBuild(b.buildId)} title="Open this build in Releases">{b.label}</button> : <strong>{b.label}</strong>}
              <span className="is-flag">{CERTAINTY_LABEL[b.certainty]}</span>
              <span>attempt {b.attemptNumber}{b.current ? ' (current)' : ' (earlier)'}</span>
              <span className="faint">{b.basis} · {FACT_PROVENANCE_LABEL[b.provenance].toLowerCase()} · built {when(b.builtAt)}</span>
            </li>
          ))}
        </ul>
      ) : <p className="faint">No recorded build holds a fix for this issue.</p>}
      {a.instances.length ? (
        <ul className="is-insts">
          {a.instances.map((i) => (
            <li key={i.instanceId} className={`is-inst f-${i.freshness}`}>
              <strong>{i.label}</strong>
              <span>{!i.last ? 'has reported nothing' : `${i.freshness === 'fresh' ? 'reports' : 'last reported'} ${i.last.buildLabel ?? (i.last.buildId ? `an unrecorded build (${i.last.buildId.slice(0, 12)})` : i.last.legacy ? 'a build from before exact identity' : 'no identity')}`}</span>
              {i.last ? <span className="faint">{when(i.last.at)} · {FACT_PROVENANCE_LABEL[i.last.provenance].toLowerCase()}{i.last.verified ? '' : ' · identity unverified'}</span> : null}
              <span className={`is-flag r-${i.runningFix}`}>{i.runningFix === 'yes' ? 'Runs the fix' : i.runningFix === 'no' ? 'Does not run the fix' : i.runningFix === 'uncertain' ? 'May run the fix' : 'Unknown whether it runs the fix'}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <details className="is-more is-exact">
        <summary>Exact versions and records</summary>
        <dl>
          {attempt ? <><dt>Current attempt</dt><dd>#{attempt.number} · {attempt.state} · {describeSource(attempt.source)}</dd></> : null}
          {sourceFull(attempt?.source).map(([k, v]) => <div key={k} className="is-dl-row"><dt>{k}</dt><dd><code>{v}</code></dd></div>)}
          {attempt?.sourceHistory.length ? <><dt>Earlier sources</dt><dd>{attempt.sourceHistory.map((h, n) => <div key={n}><code>{describeSource(h.source)}</code> <span className="faint">until {when(h.at)}</span></div>)}</dd></> : null}
          {a.builds.map((b) => <div key={`x${b.buildId}${b.attemptId}`} className="is-dl-row"><dt>{b.label}</dt><dd><code>{b.buildId}</code></dd></div>)}
          {a.instances.filter((i) => i.last).map((i) => <div key={`i${i.instanceId}`} className="is-dl-row"><dt>{i.label}</dt><dd><code>{i.last!.buildId ?? 'no identity'}</code> · from {i.last!.from}{i.last!.stage ? ` (${i.last!.stage})` : ''}{i.last!.component ? ` · ${i.last!.component}` : ''}</dd></div>)}
        </dl>
      </details>
    </section>
  );
}

/** Every resolution attempt, newest first: its state, why it started, who reported what, and the source it names. */
export function AttemptsSection({ issue }: { issue: Pick<Issue, 'attempts' | 'currentAttemptId'> }) {
  const cur = currentAttempt(issue);
  if (!issue.attempts.length) return <section className="is-sec"><h4>Attempts</h4><p className="faint">No attempt yet: one starts when a task is linked, work is created or a fix is reported.</p></section>;
  return (
    <section className="is-sec" aria-labelledby="is-at-h">
      <h4 id="is-at-h">Attempts <span className="faint">{issue.attempts.length}</span></h4>
      <ol className="is-attempts" reversed>
        {[...issue.attempts].reverse().map((a: ResolutionAttempt) => (
          <li key={a.id} className={`is-att st-${a.state}${a.id === cur?.id ? ' current' : ''}`}>
            <div className="is-att-head">
              <strong>Attempt {a.number}</strong>
              <span className={`is-flag a-${a.state}`}>{a.state === 'open' ? 'Open' : a.state === 'reported' ? 'Fix reported' : a.state === 'failed' ? 'Failed' : 'Superseded'}</span>
              {a.regression ? <span className="is-flag f-failed">Regression</span> : null}
              {a.id === cur?.id ? <span className="is-flag">Current</span> : null}
              {a.closedAt && a.id !== cur?.id ? <span className="is-flag">Closed {when(a.closedAt)}</span> : null}
              <span className="faint">started by {a.startedBy.label} · {when(a.startedAt)}</span>
            </div>
            {a.reason ? <p className="is-att-line">Why: {a.reason}</p> : null}
            {a.reportedAt ? <p className="is-att-line">Reported by {a.reportedBy?.label ?? 'someone'} {a.provenance ? <ProvenanceTag p={a.provenance} /> : null} · {when(a.reportedAt)}</p> : null}
            {a.cause ? <p className="is-att-line">Cause: {a.cause}</p> : null}
            {a.changes.length ? <ul className="is-changes">{a.changes.slice(0, 12).map((c, n) => <li key={n}><code>{c.kind === 'commit' ? `commit ${c.sha.slice(0, 10)}` : c.kind === 'integration' ? `integration of task ${c.taskId} · ${c.files.length} file${c.files.length === 1 ? '' : 's'}${c.observed ? ' · observed' : ' · claimed'}` : c.kind === 'fingerprint' ? `fingerprint ${c.fingerprint.slice(0, 16)}` : c.kind === 'file' ? c.path : c.text}</code></li>)}</ul> : null}
            {a.limitations ? <p className="is-att-line faint">Limitations: {a.limitations}</p> : null}
            <p className="is-att-line faint">Source: {describeSource(a.source)}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

const RELATION: Record<NonNullable<IssueLink['relation']>, string> = { 'duplicate-of': 'Duplicate of', 'duplicated-by': 'Duplicated by', related: 'Related to', blocks: 'Blocks', 'blocked-by': 'Blocked by', 'regression-of': 'Regression of', 'regressed-by': 'Regressed by' };
export interface LinkedProps { issue: Issue; tasks: IssueTaskView[]; onTask: (t: IssueTaskView) => void; onIssue: (projectId: string, issueId: string, key?: string) => void; onConversation: (l: IssueLink) => void; onUnlink?: (l: IssueLink) => void }
/** Linked work: tasks with their live status (or the summary kept when the task is gone), conversations, other issues. */
export function LinkedWork({ issue, tasks, onTask, onIssue, onConversation, onUnlink }: LinkedProps) {
  const live = issue.links.filter((l) => !l.removedAt);
  const others = live.filter((l) => l.kind === 'issue');
  const convs = live.filter((l) => l.kind === 'conversation' || l.kind === 'message');
  const rest = live.filter((l) => l.kind === 'run' || l.kind === 'change');
  const linkOf = (t: IssueTaskView) => live.find((l) => l.id === t.linkId);
  return (
    <div className="is-linked">
      {tasks.length ? (
        <ul className="is-tasks" aria-label="Linked tasks">
          {tasks.map((t) => (
            <li key={t.linkId} className={`is-task${t.gone ? ' gone' : ''}`}>
              <button className="is-link" onClick={() => onTask(t)} disabled={t.gone} title={t.gone ? 'The task or its team no longer exists: the summary kept when it was linked is shown' : 'Open the team’s tasks'}>T{t.number ?? '?'} {t.title}</button>
              <span className="faint">{t.teamName}{t.teamArchived ? ' (archived)' : ''}</span>
              <span className="is-flag">{t.gone ? 'Gone' : t.status ?? 'unknown'}</span>
              {t.integrations ? <span className="faint">{t.integrations} integration{t.integrations === 1 ? '' : 's'} observed</span> : null}
              {onUnlink && linkOf(t) ? <button className="sw-icon-btn" onClick={() => onUnlink(linkOf(t)!)} aria-label={`Unlink T${t.number ?? ''} ${t.title}`} title="Unlink (the task is not changed)"><Undo2 size={12} /></button> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {others.length ? (
        <ul className="is-tasks" aria-label="Other issues">
          {others.map((l) => (
            <li key={l.id}>
              <span className="faint">{l.relation ? RELATION[l.relation] : 'Linked to'}</span>
              <button className="is-link" onClick={() => l.ref.issueId && onIssue(l.ref.projectId ?? issue.projectId, l.ref.issueId, l.summary.note)}>{l.summary.note ?? 'an issue'} {l.summary.title}</button>
              {onUnlink && l.relation !== 'duplicate-of' && l.relation !== 'duplicated-by' ? <button className="sw-icon-btn" onClick={() => onUnlink(l)} aria-label={`Unlink ${l.summary.note ?? 'issue'}`}><Undo2 size={12} /></button> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {convs.length ? (
        <ul className="is-tasks" aria-label="Conversations and messages">
          {convs.map((l) => (
            <li key={l.id}>
              <MessageSquare size={12} aria-hidden />
              <button className="is-link" onClick={() => onConversation(l)}>{l.kind === 'message' ? (l.ref.provider ? 'A message' : `Message #${l.ref.seq ?? '?'}`) : 'Conversation'} · {l.summary.title}</button>
              <span className="faint">{l.ref.roomId ? 'shared conversation' : 'managed conversation'}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {rest.length ? <ul className="is-tasks">{rest.map((l) => <li key={l.id}><span className="faint">{l.kind}</span> {l.summary.title}</li>)}</ul> : null}
      {!tasks.length && !others.length && !convs.length && !rest.length ? <p className="faint">Nothing linked yet.</p> : null}
    </div>
  );
}

export interface EvidenceProps { projectId: string; issueId: string; evidence: EvidenceRecord[]; onRemove?: (e: EvidenceRecord) => void; onMore?: (e: EvidenceRecord) => void; more?: Record<string, string> }
/**
 * Retained evidence: sniffed images inline (lazy), text excerpts bounded with the rest on request, every file downloadable.
 * A removed piece keeps its tombstone (who, when, why); its bytes are gone.
 */
export function EvidenceList({ projectId, issueId, evidence, onRemove, onMore, more = {} }: EvidenceProps) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (!evidence.length) return <p className="faint">No evidence yet. Paste a screenshot, drop a file, or add a text excerpt.</p>;
  return (
    <ul className="is-evidence">
      {[...evidence].reverse().map((e) => {
        if (e.removed) return (
          <li key={e.id} className="is-evi removed">
            <Trash2 size={12} aria-hidden />
            <span><s>{e.name}</s> · removed by {e.removed.by.label} {when(e.removed.at)}: {e.removed.reason}</span>
          </li>
        );
        const text = more[e.id] ?? e.text ?? '';
        const long = text.length > 1200;
        return (
          <li key={e.id} className={`is-evi k-${e.kind}`}>
            <div className="is-evi-head">
              {e.blob?.image ? <ImageIcon size={12} aria-hidden /> : e.kind === 'message-excerpt' ? <MessageSquare size={12} aria-hidden /> : <FileText size={12} aria-hidden />}
              <strong className="is-evi-name" title={e.name}>{e.name}</strong>
              <span className="faint">{e.kind.replace('-', ' ')}{e.blob ? ` · ${bytes(e.blob.bytes)}` : ''} · {e.addedBy.label} · {when(e.addedAt)} · {FACT_PROVENANCE_LABEL[e.provenance].toLowerCase()}</span>
              <span className="grow" />
              {e.blob ? <a className="sw-icon-btn" href={evidenceUrl(projectId, issueId, e.id, true)} download={e.name} aria-label={`Download ${e.name}`} title="Download"><Download size={12} /></a> : null}
              {onRemove ? <button className="sw-icon-btn" onClick={() => onRemove(e)} aria-label={`Remove ${e.name}`} title="Remove (a tombstone stays)"><Trash2 size={12} /></button> : null}
            </div>
            {e.blob?.image ? <a href={evidenceUrl(projectId, issueId, e.id)} target="_blank" rel="noreferrer" className="is-evi-img"><img src={evidenceUrl(projectId, issueId, e.id)} alt={e.name} loading="lazy" decoding="async" /></a> : null}
            {text ? (
              <>
                <pre className={`is-evi-text${long && !open[e.id] ? ' folded' : ''}`}>{long && !open[e.id] ? `${text.slice(0, 1200)}…` : text}</pre>
                <div className="is-evi-foot">
                  {long ? <button className="btn sm ghost" onClick={() => setOpen({ ...open, [e.id]: !open[e.id] })} aria-expanded={!!open[e.id]}>{open[e.id] ? 'Show less' : `Show all ${text.length.toLocaleString()} characters`}</button> : null}
                  {e.truncated && onMore && !more[e.id] ? <button className="btn sm ghost" onClick={() => onMore(e)}>Read the rest from the record</button> : null}
                  {e.origin.kind === 'message' ? <span className="faint">From {e.origin.conversationKind === 'observed' ? 'a message from an agent\'s conversation' : `message #${e.origin.seq ?? '?'}`}{e.origin.label ? ` in ${e.origin.label}` : ''}</span> : null}
                </div>
              </>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** A refused save: field by field, what was opened, what you typed and what the record holds now. */
export function ConflictView({ rows, current, onReapply, onDiscard, busy }: { rows: ConflictRow[]; current: Issue; onReapply: () => void; onDiscard: () => void; busy?: boolean }) {
  const by = current.history.at(-1)?.by.label;
  return (
    <div className="is-conflict" role="alert">
      <div className="is-conflict-head"><AlertTriangle size={14} aria-hidden /><strong>This issue changed elsewhere since you started editing</strong><span className="faint">now revision {current.revision}{by ? `; last status change by ${by}` : ''} · updated {when(current.updatedAt)}</span></div>
      <p className="faint">Nothing was saved. Your text is kept here. Compare, then apply your changes on the current record or drop them.</p>
      <table className="is-conflict-table ui-table">
        <thead><tr><th scope="col">Field</th><th scope="col">Yours</th><th scope="col">Now on the record</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.field} className={r.clash ? 'clash' : ''}>
              <th scope="row">{r.label}{r.clash ? <span className="is-flag f-failed">Both changed</span> : r.theyChanged ? <span className="is-flag">Changed elsewhere</span> : null}</th>
              <td>{r.iChanged ? <pre>{r.mine || '(empty)'}</pre> : <span className="faint">not changed by you</span>}</td>
              <td><pre>{r.theirs || '(empty)'}</pre></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="is-sheet-foot">
        <button className="btn sm primary" onClick={onReapply} disabled={busy}>Apply my changes on the current record</button>
        <button className="btn sm ghost" onClick={onDiscard} disabled={busy}>Drop mine, keep the record</button>
      </div>
    </div>
  );
}

/** Status history: every transition with its reason. */
export function HistoryList({ issue }: { issue: Pick<Issue, 'history' | 'createdAt' | 'createdBy' | 'createdKey'> & Partial<Pick<Issue, 'origin'>> }) {
  const o = issue.origin;
  return (
    <ol className="is-history">
      {[...issue.history].reverse().map((h, n) => (
        <li key={n}><ChevronRight size={11} aria-hidden /><span>{statusLabel(h.from)} → <strong>{statusLabel(h.to)}</strong>{h.reason ? `: ${h.reason}` : ''}</span><span className="faint">{h.by.label} · {when(h.at)}</span></li>
      ))}
      <li><ChevronRight size={11} aria-hidden /><span>Filed as {issue.createdKey}</span><span className="faint">{issue.createdBy.label} · {when(issue.createdAt)}</span></li>
      {/* an issue imported from a file (2026-11-20): the file's item, its claimed author and where it says it came from; and
          whether the issues drop folder filed it (another session on this PC left the file there) */}
      {o?.kind === 'import-file' ? <li><ChevronRight size={11} aria-hidden /><span>{o.via === 'drop-folder' ? 'Filed through the issues drop folder from' : 'Imported from'} {o.file ? `the file ${o.file}` : 'a file'} as item {o.ref}{o.author ? `, written by ${o.author} (as the file says)` : ''}{o.source ? `. Source: ${o.source}` : ''}</span><span className="faint">imported, not verified</span></li> : null}
    </ol>
  );
}
