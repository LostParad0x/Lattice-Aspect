import { useId, useState } from 'react';
import { Ban, CircleAlert, Download, GitMerge, ListChecks, MessageSquare, RefreshCw, Undo2, Upload } from 'lucide-react';
import { REVIEW_VERDICTS, SOURCE_LIMITS, type ReviewVerdict, type SourceConflict } from '@shared/collab/source';
import { StateTag } from '../ProjectsView';
import { DiffView, type DiffMode } from './DiffView';
import { ActorLabel, Oid, Person, ProposalTag, RefusalNote, When, type People } from './parts';
import { actionsFor, integrateBlocker, textProblem, type SourceRefusal, type SourceRights } from './flows';
import { approvalWords, proposalState, PROPOSAL_WORDS } from './words';
import type { SourceProposalView } from './api';
import type { DiffState } from './useProposal';

/**
 * One proposal (package P2): what it is and where it stands, its revisions, reviews and evidence, what this person may do
 * with it here, and the changes of the revision shown with their line threads. Pure: every action comes in as a callback.
 */

const VERDICT_WORDS: Record<ReviewVerdict, { label: string; done: string; tone: 'ok' | 'warn' | 'idle' }> = {
  approve: { label: 'Approve', done: 'Approved', tone: 'ok' },
  changes: { label: 'Request changes', done: 'Asked for changes', tone: 'warn' },
  comment: { label: 'Comment', done: 'Commented', tone: 'idle' },
};

export interface ProposalViewProps {
  view: SourceProposalView;
  shownRev: number;
  people: People;
  me: string | null;
  rights: SourceRights;
  attached: boolean;
  requiredApprovals: number;
  /** An integration is being finished on this PC (the engine's journal). */
  journal: boolean;
  /** Something the person started here is running (an integration, a rebase, a review): actions wait. */
  busy: string | null;
  acceptedCommit: string | null;
  diff: DiffState;
  more: boolean;
  mode: DiffMode;
  conflicts: SourceConflict[] | null;
  /** The linked shared task's title, when this PC holds the task. */
  taskTitle?: string | null;
  onMode: (m: DiffMode) => void;
  onRev: (rev: number | null) => void;
  onMore: () => void;
  onRetryDiff: () => void;
  onIntegrate: () => void;
  onReject: () => void;
  onWithdraw: () => void;
  onRebase: () => void;
  onRevise: () => void;
  onFetch: () => void;
  onDismissConflicts: () => void;
  onReview: (verdict: ReviewVerdict, body: string) => Promise<SourceRefusal | null>;
  onComment: (anchor: { path: string; line: number; side: 'old' | 'new' }, body: string) => Promise<boolean>;
  onReply: (threadId: string, body: string) => Promise<boolean>;
  onResolve: (threadId: string, resolved: boolean) => void;
}

function ReviewForm({ rev, approve, busy, onReview }: { rev: number; approve: 'yes' | 'own' | 'no'; busy: boolean; onReview: ProposalViewProps['onReview'] }) {
  const [verdict, setVerdict] = useState<ReviewVerdict>('comment');
  const [body, setBody] = useState('');
  const [problem, setProblem] = useState<SourceRefusal | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const id = useId();
  const bad = textProblem(body, SOURCE_LIMITS.commentChars, verdict !== 'approve');
  const send = async () => {
    setProblem(null); setSent(null); setSending(true);
    const r = await onReview(verdict, body);
    setSending(false);
    if (r) setProblem(r); else { setSent(`${VERDICT_WORDS[verdict].done} on revision ${rev}.`); setBody(''); setVerdict('comment'); }
  };
  return <section className="shp-card src-reviewform" aria-label="Your review">
    <h4>Your review of revision {rev}</h4>
    <div className="src-verdicts" role="radiogroup" aria-label="Verdict">
      {REVIEW_VERDICTS.map((v) => {
        const off = v === 'approve' && approve !== 'yes';
        return <label key={v} className={`src-radio${off ? ' off' : ''}`}><input type="radio" name={id} checked={verdict === v} disabled={off || busy} onChange={() => setVerdict(v)} /> {VERDICT_WORDS[v].label}</label>;
      })}
    </div>
    {approve === 'own' ? <p className="faint tiny">You cannot approve your own proposal. Another member reviews it.</p> : null}
    <label className="label" htmlFor={`${id}-b`}>{verdict === 'approve' ? 'Note (optional)' : verdict === 'changes' ? 'What should change' : 'Comment'}</label>
    <textarea id={`${id}-b`} className="textarea" rows={3} value={body} onChange={(e) => setBody(e.target.value)} disabled={busy} aria-describedby={`${id}-h`}
      onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !bad) { e.preventDefault(); void send(); } }} />
    <p id={`${id}-h`} className={`tiny ${body && bad ? 'sy-warn' : 'faint'}`} aria-live="polite">{body && bad ? bad : `Attached to revision ${rev}. If the proposal is revised, approvals and requests for changes stop counting and it is reviewed again.`}</p>
    <div className="tl-row"><span className="grow" /><button type="button" className="btn primary sm" disabled={busy || !!bad} onClick={() => void send()}>{sending ? 'Sending…' : `Send: ${VERDICT_WORDS[verdict].label.toLowerCase()}`}</button></div>
    {sent ? <p className="faint tiny" role="status">{sent}</p> : null}
    {problem ? <RefusalNote r={problem} onDismiss={() => setProblem(null)} /> : null}
  </section>;
}

function Conflicts({ list, onFetch, onDismiss }: { list: SourceConflict[]; onFetch: () => void; onDismiss: () => void }) {
  const side = (v: SourceConflict['base']) => v ? <><span>present</span> <Oid oid={v.blob} kind="blob" />{v.kept ? <span className="faint"> · kept on this PC</span> : <span className="faint"> · too large to keep</span>}</> : <span className="faint">no file</span>;
  return <section className="shp-card src-conflicts" aria-label="Rebase conflicts" role="alert">
    <h4>The rebase did not apply cleanly</h4>
    <p>Nothing was changed: the proposal stays at its revision. Each file below was changed both in the accepted source and in the proposal. Its three versions are kept by their Git ids.</p>
    <table className="src-ctable ui-table">
      <thead><tr><th scope="col">File</th><th scope="col">Base (what the proposal started from)</th><th scope="col">Current (accepted now)</th><th scope="col">Proposed</th></tr></thead>
      <tbody>{list.map((c) => <tr key={c.path}><th scope="row"><code>{c.path}</code></th><td>{side(c.base)}</td><td>{side(c.current)}</td><td>{side(c.proposed)}</td></tr>)}</tbody>
    </table>
    <p className="faint">To resolve: fetch the proposal into a local branch, merge or rebase it onto the accepted revision there, settle each file, then update the proposal from that branch.</p>
    <div className="tl-row"><button type="button" className="btn sm" onClick={onFetch}><Download size={12} aria-hidden /> Fetch into a local branch…</button><button type="button" className="btn ghost sm" onClick={onDismiss}>Dismiss</button></div>
  </section>;
}

export function ProposalView(p: ProposalViewProps) {
  const { view, shownRev, people, me, rights, attached, requiredApprovals, journal, busy, diff } = p;
  const st = proposalState(view), acts = actionsFor(rights, view, me, attached);
  const blocker = integrateBlocker(view, journal);
  const current = shownRev === view.rev;
  const nowBusy = !!busy || journal;
  const revAt = view.revisions.find((r) => r.rev === shownRev);
  const reviews = [...view.reviews].sort((a, b) => b.at - a.at);
  const shownThreads = view.threadList;
  return <div className="src-detail">
    <section className="shp-card src-head" aria-label="Proposal">
      <div className="src-titlerow">
        <h3 className="src-title">{view.title}</h3>
        <ProposalTag state={st} />
      </div>
      <p className="src-about faint">{PROPOSAL_WORDS[st].about}</p>
      <dl className="src-facts">
        <dt>Author</dt><dd><ActorLabel actor={view.author} people={people} /></dd>
        <dt>Revision</dt><dd>{view.rev}{view.revisions.length > 1 ? ` of ${view.revisions.length} made` : ''}</dd>
        <dt>Base</dt><dd><Oid oid={view.base.commit} />{view.stale ? <span className="sy-warn"> · not the accepted revision (<Oid oid={p.acceptedCommit} />)</span> : <span className="faint"> · the accepted revision</span>}</dd>
        <dt>Result</dt><dd><Oid oid={view.tree} kind="tree" /> <span className="faint">({view.files} file{view.files === 1 ? '' : 's'}, patch {(view.patch.length / 1024).toFixed(view.patch.length < 10_240 ? 1 : 0)} KiB)</span></dd>
        {view.status === 'open' ? <><dt>Reviews</dt><dd>{approvalWords(view.approvals, requiredApprovals)}{view.changesRequested ? <span className="sy-warn"> · {view.changesRequested} asking for changes</span> : null}</dd></> : null}
        {view.links.task ? <><dt>Task</dt><dd>{p.taskTitle ? <span title={view.links.task}>{p.taskTitle}</span> : <span className="faint">a shared task not on this PC</span>}</dd></> : null}
        {view.links.issue ? <><dt>Issue</dt><dd><code>{view.links.issue}</code> <span className="faint">on the author’s board</span></dd></> : null}
        {view.document ? <><dt>From</dt><dd>a shared document’s checkpoint</dd></> : null}
        {view.evidence.length ? <><dt>Evidence</dt><dd className="src-evidence">{view.evidence.map((e) => <code key={e}>{e}</code>)}</dd></> : null}
        {view.integrated ? <><dt>Integrated</dt><dd>as <Oid oid={view.integrated.commit} /> by <Person id={view.integrated.by} people={people} /></dd></> : null}
        {view.rejected ? <><dt>Rejected</dt><dd>by <Person id={view.rejected.by} people={people} />{view.rejected.reason ? <>: <q>{view.rejected.reason}</q></> : null}</dd></> : null}
        <dt>Content</dt><dd>{view.content === 'here' ? 'on this PC' : <span className="sy-warn">not on this PC yet: it is fetched from the host when the changes are read</span>}</dd>
      </dl>
      {view.body ? <p className="src-pbody">{view.body}</p> : null}
      {view.status === 'open' ? <div className="src-actions" role="group" aria-label="What you can do">
        {acts.integrate === 'yes' ? <button type="button" className="btn primary sm" onClick={p.onIntegrate} disabled={nowBusy || !!blocker || !current} aria-describedby={blocker ? 'src-int-why' : undefined}><GitMerge size={12} aria-hidden /> Integrate revision {view.rev}</button> : null}
        {acts.rebase && view.stale ? <button type="button" className="btn sm" onClick={p.onRebase} disabled={nowBusy}><RefreshCw size={12} aria-hidden /> Rebase onto the accepted revision</button> : null}
        {acts.revise ? <button type="button" className="btn sm" onClick={p.onRevise} disabled={nowBusy}><Upload size={12} aria-hidden /> Update from my checkout…</button> : null}
        {acts.fetch ? <button type="button" className="btn sm" onClick={p.onFetch} disabled={nowBusy}><Download size={12} aria-hidden /> Fetch into a local branch…</button> : null}
        {acts.reject ? <button type="button" className="btn ghost sm" onClick={p.onReject} disabled={nowBusy}><Ban size={12} aria-hidden /> Reject…</button> : null}
        {acts.withdraw ? <button type="button" className="btn ghost sm" onClick={p.onWithdraw} disabled={nowBusy}><Undo2 size={12} aria-hidden /> Withdraw…</button> : null}
      </div> : acts.fetch ? <div className="src-actions"><button type="button" className="btn sm" onClick={p.onFetch} disabled={nowBusy}><Download size={12} aria-hidden /> Fetch into a local branch…</button></div> : null}
      {view.status === 'open' && acts.integrate === 'yes' && blocker ? <p id="src-int-why" className="faint tiny">Not ready to integrate: {blocker}</p> : null}
      {view.status === 'open' && acts.integrate === 'host-only' ? <p className="src-hostonly"><CircleAlert size={12} aria-hidden /> Only the host integrates. This PC is not the project’s host, so integration is done on the host by its owner or a maintainer there.</p> : null}
      {view.status === 'open' && !rights.integrateRole ? <p className="faint tiny">An owner or maintainer integrates it on the host once it is approved.</p> : null}
      {view.stale && view.status === 'open' && !acts.rebase ? <p className="faint tiny">It needs a rebase: its author (or an owner or maintainer) does it. You can still fetch it into a local branch to try it.</p> : null}
      {!attached ? <p className="faint tiny">This shared project is not attached to a folder on this PC: proposing, rebasing and fetching need one.</p> : null}
    </section>

    {p.conflicts?.length ? <Conflicts list={p.conflicts} onFetch={p.onFetch} onDismiss={p.onDismissConflicts} /> : null}

    <div className="src-detail-cols">
      <section className="shp-card src-changes" aria-label="Changes">
        <div className="src-changes-head">
          <h4>Changes</h4>
          {view.revisions.length > 1 ? <label className="src-revpick">Revision <select className="input" value={shownRev} onChange={(e) => p.onRev(Number(e.target.value) === view.rev ? null : Number(e.target.value))}>
            {[...view.revisions].sort((a, b) => b.rev - a.rev).map((r) => <option key={r.rev} value={r.rev}>{r.rev}{r.rev === view.rev ? ' (current)' : ''}</option>)}
          </select></label> : null}
          {revAt ? <span className="faint tiny">by <ActorLabel actor={revAt.by} people={people} /> · <When at={revAt.at} /></span> : null}
        </div>
        {!current ? <p className="src-oldrev"><CircleAlert size={12} aria-hidden /> You are reading revision {shownRev}. The current one is {view.rev}. Reviews go on the current revision. <button type="button" className="btn ghost sm" onClick={() => p.onRev(null)}>Show revision {view.rev}</button></p> : null}
        {diff.error ? <RefusalNote r={diff.error} onRetry={p.onRetryDiff} /> : null}
        {diff.loading && !diff.files.length ? <p className="shp-quiet" role="status">{view.content === 'missing' ? 'Getting the content from the host, then reading the changes… This can take up to a minute.' : 'Reading the changes…'}</p> : null}
        {!diff.error && (diff.files.length || !diff.loading) ? <DiffView files={view.fileList} diffs={diff.files} rev={shownRev} threads={shownThreads} people={people} mode={p.mode} canDiscuss={rights.discuss} busy={nowBusy}
          partial={diff.partial} onMode={p.onMode} onComment={p.onComment} onReply={p.onReply} onResolve={p.onResolve} /> : null}
        {p.more ? <div className="src-more"><span className="faint">Only part of this revision’s changes is read so far.</span><button type="button" className="btn sm" onClick={p.onMore}>Read more of the changes</button></div> : null}
        {diff.loading && diff.files.length ? <p className="faint tiny" role="status">Reading more of the changes…</p> : null}
        {diff.binary ? <p className="faint tiny">{diff.binary} binary file{diff.binary === 1 ? '' : 's'} changed (not shown).</p> : null}
      </section>

      <aside className="src-side-col">
        {acts.review && current ? <ReviewForm rev={view.rev} approve={acts.approve} busy={nowBusy} onReview={p.onReview} /> : null}
        <section className="shp-card" aria-label="Reviews">
          <h4><ListChecks size={12} aria-hidden /> Reviews</h4>
          {!reviews.length ? <p className="faint">No reviews yet.</p> : <ul className="src-reviews">
            {reviews.map((r, i) => <li key={`${r.by}-${r.at}-${i}`} className={r.current ? '' : 'old'}>
              <div className="src-chead"><StateTag tone={r.current ? VERDICT_WORDS[r.verdict].tone : 'idle'} label={VERDICT_WORDS[r.verdict].done} /><Person id={r.by} people={people} /><When at={r.at} /></div>
              <div className="faint tiny">{r.current ? `On revision ${r.rev}, the current one.` : `On revision ${r.rev}, an older one: it does not count for revision ${view.rev}.`}</div>
              {r.body ? <p className="src-cbody">{r.body}</p> : null}
            </li>)}
          </ul>}
          {view.trimmed ? <p className="faint tiny">Older reviews or threads are left out of this answer. The newest are shown.</p> : null}
        </section>
        <section className="shp-card" aria-label="Revisions">
          <h4>Revisions</h4>
          <ol className="src-revs" reversed>
            {[...view.revisions].sort((a, b) => b.rev - a.rev).map((r) => <li key={r.rev}>
              <button type="button" className={`src-revbtn${r.rev === shownRev ? ' sel' : ''}`} aria-current={r.rev === shownRev ? 'true' : undefined} onClick={() => p.onRev(r.rev === view.rev ? null : r.rev)}>
                <b>Revision {r.rev}</b>{r.rev === view.rev ? <span className="faint"> (current)</span> : null}
              </button>
              <div className="faint tiny">on <Oid oid={r.base.commit} /> · {r.files} file{r.files === 1 ? '' : 's'} · <When at={r.at} /></div>
            </li>)}
          </ol>
        </section>
        {view.threads ? <p className="faint tiny src-threadcount"><MessageSquare size={11} aria-hidden /> {view.threads} line thread{view.threads === 1 ? '' : 's'}; {view.threadList.filter((t) => !t.resolved).length} open.</p> : null}
      </aside>
    </div>
  </div>;
}

