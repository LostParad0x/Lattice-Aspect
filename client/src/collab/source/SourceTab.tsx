import { useEffect, useMemo, useState } from 'react';
import { CircleAlert, Download, GitBranch, GitCommitHorizontal, GitPullRequestArrow, LoaderCircle, RefreshCw } from 'lucide-react';
import { SOURCE_LIMITS, type ReviewVerdict, type SourceConflict } from '@shared/collab/source';
import type { RoomTaskView } from '@shared/collab/room';
import { useShared } from '../../queries/shared';
import { detailQuery, identityQuery } from '../data';
import { newRequestKey } from '../api';
import { projectWords } from '../words';
import { sourceApi } from './api';
import { lastFailure, proposalsQuery, refreshSource, statusQuery } from './data';
import { rightsOf, sourceRefusalOf, writtenWords, type SourceRefusal } from './flows';
import { Queue } from './Queue';
import { ProposalView } from './ProposalView';
import { useProposal } from './useProposal';
import { ConfirmDialog, FetchDialog, IntegrateBody, ProposeDialog, RejectDialog } from './dialogs';
import { Oid, RefusalNote } from './parts';
import { fetchBranchName, shortOid, type QueueFilter } from './words';
import type { DiffMode } from './DiffView';
import '../shared-projects.css';
import './source.css';

/**
 * The shared project's Source tab (package P2, feature F06; BRIEF 8.1, 8.2 and 15): the accepted source revision, the
 * proposal queue, review with unified and side-by-side diffs and line threads, integration on the host, and fetching a
 * proposal into a local branch. A tab of the project's workspace shell (3E's registry, `client/src/collab/project/tabs.ts`):
 * it takes only the project's id and reads everything else itself.
 *
 * What is shown is always the host's record as this PC last received it: an action's result is said as accepted or as on its
 * way, never as done before the host has it; an integration in progress is said as such and the accepted revision shown stays
 * the last complete one until the whole change is in.
 */

const MODE_KEY = 'aos.collab.source.diffMode';
function savedMode(): DiffMode {
  try { const v = window.localStorage.getItem(MODE_KEY); if (v === 'split' || v === 'unified') return v; } catch { /* storage not available */ }
  return typeof window !== 'undefined' && window.innerWidth >= 1600 ? 'split' : 'unified';
}
function saveMode(m: DiffMode) { try { window.localStorage.setItem(MODE_KEY, m); } catch { /* storage not available */ } }

type Dialog =
  | { kind: 'propose' } | { kind: 'revise' } | { kind: 'fetch' } | { kind: 'fetch-accepted' }
  | { kind: 'reject' } | { kind: 'withdraw' } | { kind: 'integrate' } | null;
interface Note { id: string; text: string; tone: 'ok' | 'pending' | 'bad'; refusal?: SourceRefusal; proposalId?: string }

export function SourceTab({ projectId }: { projectId: string }) {
  const project = useShared(detailQuery(projectId));
  const identity = useShared(identityQuery);
  const status = useShared(statusQuery(projectId));
  const queue = useShared(proposalsQuery(projectId));
  const [filter, setFilter] = useState<QueueFilter>('open');
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setModeState] = useState<DiffMode>(savedMode);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Note[]>([]);
  const [conflicts, setConflicts] = useState<{ proposalId: string; list: SourceConflict[] } | null>(null);
  const [tasks, setTasks] = useState<RoomTaskView[]>([]);
  const [approvals, setApprovals] = useState<number | null>(null);

  const detail = project.data;
  const st = status.data, list = queue.data?.proposals;
  const people = detail?.people ?? null;
  const me = people?.find((x) => x.you)?.personId ?? identity.data?.personId ?? null;
  const rights = rightsOf(detail);
  const attached = !!st?.attached;
  const required = st?.settings.requiredApprovals ?? 1;
  const summary = list?.find((x) => x.proposalId === selected) ?? null;
  const version = summary ? summary.updatedAt * 1000 + summary.rev * 10 + summary.threads : 0;
  const prop = useProposal(projectId, selected, version);

  // the first open proposal is shown when nothing is picked yet, so the tab never opens on an empty right side
  useEffect(() => {
    if (selected && list?.some((x) => x.proposalId === selected)) return;
    const first = list?.filter((x) => (filter === 'all' ? true : filter === 'closed' ? x.status === 'rejected' || x.status === 'withdrawn' : x.status === filter)).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (first && !selected) setSelected(first.proposalId);
  }, [list, selected, filter]);
  // a note about a proposal that was on its way goes once the queue holds it
  useEffect(() => { if (list) setNotes((ns) => ns.filter((n) => !(n.tone === 'pending' && n.proposalId && list.some((x) => x.proposalId === n.proposalId)))); }, [list]);
  useEffect(() => {
    let live = true;
    sourceApi.tasks(projectId).then((r) => { if (live) setTasks(r.tasks); }, () => undefined);
    return () => { live = false; };
  }, [projectId]);

  const setMode = (m: DiffMode) => { setModeState(m); saveMode(m); };
  const note = (n: Omit<Note, 'id'>) => setNotes((ns) => [{ ...n, id: newRequestKey() }, ...ns].slice(0, 4));
  const dismiss = (id: string) => setNotes((ns) => ns.filter((n) => n.id !== id));

  /** One change: busy while it runs, its answer said as accepted or pending, a refusal said with what to do. */
  async function run<T extends { durability?: string }>(label: string, work: () => Promise<T>, done: (r: T) => string, proposalId?: string): Promise<SourceRefusal | null> {
    setBusy(label);
    try {
      const r = await work();
      const w = r.durability ? writtenWords(r as never) : { text: '', pending: false };
      note({ text: `${done(r)} ${w.text}`.trim(), tone: w.pending ? 'pending' : 'ok', ...(proposalId ? { proposalId } : {}) });
      return null;
    } catch (e) {
      const ref = sourceRefusalOf(e);
      if (ref.conflicts && proposalId) setConflicts({ proposalId, list: ref.conflicts });
      return ref;
    } finally {
      setBusy(null);
      refreshSource(projectId);
      void prop.reload();
    }
  }
  const failNote = (r: SourceRefusal | null) => { if (r && !r.conflicts) note({ text: r.title, tone: 'bad', refusal: r }); };

  const view = prop.view && prop.view.proposalId === selected ? prop.view : null;
  const shownRev = prop.shownRev ?? view?.rev ?? 1;
  const handlers = view ? {
    onIntegrate: () => setDialog({ kind: 'integrate' }),
    onReject: () => setDialog({ kind: 'reject' }),
    onWithdraw: () => setDialog({ kind: 'withdraw' }),
    onRevise: () => setDialog({ kind: 'revise' }),
    onFetch: () => setDialog({ kind: 'fetch' }),
    onRebase: async () => failNote(await run('rebase', () => sourceApi.rebase(projectId, view.proposalId, newRequestKey()), (r) => `Rebased: revision ${r.rev} is based on the accepted revision. It is reviewed again.`, view.proposalId)),
    onReview: (verdict: ReviewVerdict, body: string) => run('review', () => sourceApi.review(projectId, view.proposalId, { rev: view.rev, verdict, body, requestKey: newRequestKey() }), () => 'Review sent.'),
    onComment: async (anchor: { path: string; line: number; side: 'old' | 'new' }, body: string) => { const r = await run('comment', () => sourceApi.comment(projectId, view.proposalId, { body, at: { rev: shownRev, anchor }, requestKey: newRequestKey() }), () => 'Comment sent.'); failNote(r); return !r; },
    onReply: async (threadId: string, body: string) => { const r = await run('reply', () => sourceApi.comment(projectId, view.proposalId, { body, replyTo: threadId, requestKey: newRequestKey() }), () => 'Reply sent.'); failNote(r); return !r; },
    onResolve: async (threadId: string, resolved: boolean) => failNote(await run('resolve', () => sourceApi.resolve(projectId, view.proposalId, threadId, resolved, newRequestKey()), () => (resolved ? 'Thread resolved.' : 'Thread reopened.'))),
  } : null;

  const integrate = async () => {
    if (!view) return;
    const r = await run('integrate', () => sourceApi.integrate(projectId, view.proposalId, view.rev, newRequestKey()), (a) => `Integrated revision ${view.rev} of “${view.title}” as ${shortOid(a.commit)}.`, view.proposalId);
    failNote(r);
  };

  // ------------------------------------------------------------ the states before there is anything to show
  const projectState = detail ? projectWords(detail) : null;
  const disconnected = !!detail && (!detail.open || !!detail.ended || ['waiting-for-host', 'reconnecting', 'closed', 'stopped', 'idle', 'connecting'].includes(detail.state));
  const firstError = status.error && !st ? sourceRefusalOf(lastFailure('status', projectId) ?? new Error(status.error)) : null;
  const loading = !st && !status.error;

  const taskTitle = useMemo(() => (view?.links.task ? tasks.find((t) => t.taskId === view.links.task)?.title ?? null : null), [view, tasks]);

  return <div className="shp src" aria-busy={busy ? true : undefined}>
    <div className="shp-scroll src-scroll">
      <div className="src-page">
        {/* -------------------------------------------------- the accepted revision */}
        <section className="shp-card src-accepted" aria-label="Accepted source">
          <div className="src-acc-row">
            <GitCommitHorizontal size={16} aria-hidden />
            <div className="src-acc-main">
              <h3 className="src-acc-title">Accepted source</h3>
              {st?.accepted
                ? <div className="src-acc-facts"><span>Revision <Oid oid={st.accepted.commit} /></span><span className="faint">{st.accepted.revisions} integration{st.accepted.revisions === 1 ? '' : 's'} so far</span>{st.accepted.proposalId ? <button type="button" className="btn ghost sm" onClick={() => { setFilter('integrated'); setSelected(st.accepted!.proposalId); }}>Show the last integrated proposal</button> : null}</div>
                : st ? <div className="faint">No accepted revision yet.</div> : status.error ? <div className="faint">Could not be read just now.</div> : <div className="faint">Reading…</div>}
              {st?.checkout ? <div className="src-acc-facts faint tiny">
                <span><GitBranch size={11} aria-hidden /> This PC’s checkout: {st.checkout.branch ? <>on <code>{st.checkout.branch}</code></> : 'not on a branch'}{st.checkout.head ? <> at <Oid oid={st.checkout.head} /></> : null}</span>
                <span>{st.checkout.dirty ? `${st.checkout.dirty} uncommitted change${st.checkout.dirty === 1 ? '' : 's'}` : 'no uncommitted changes'}</span>
                {st.accepted ? <span>{st.checkout.hasAccepted ? 'holds the accepted revision' : <span className="sy-warn">does not hold the accepted revision yet</span>}</span> : null}
              </div> : st && !attached ? <div className="faint tiny">Not attached to a folder on this PC: you can read and review, but proposing and fetching need the project attached to a local checkout.</div> : st && attached && !st.checkout?.repo ? <div className="sy-warn tiny">The project’s folder is not a Git checkout.</div> : null}
            </div>
            <div className="src-acc-actions">
              {rights.propose ? <button type="button" className="btn primary sm" disabled={!st?.accepted || !attached || !!busy} onClick={() => setDialog({ kind: 'propose' })} title={!attached ? 'Attach the project to a local checkout first' : !st?.accepted ? 'The project has no accepted revision yet' : undefined}><GitPullRequestArrow size={12} aria-hidden /> Propose a change…</button> : null}
              {st?.accepted ? <button type="button" className="btn sm" disabled={!attached || !!busy} onClick={() => setDialog({ kind: 'fetch-accepted' })}><Download size={12} aria-hidden /> Fetch the accepted revision…</button> : null}
              <button type="button" className="btn ghost sm icon" aria-label="Read again" title="Read again" onClick={() => { refreshSource(projectId); void prop.reload(); }}><RefreshCw size={13} aria-hidden /></button>
            </div>
          </div>
          {st && rights.integrateRole ? <div className="src-policy">
            <label className="faint tiny" htmlFor={`src-appr-${projectId}`}>Approvals needed to integrate</label>
            <select id={`src-appr-${projectId}`} className="input src-appr" value={approvals ?? required} onChange={(e) => setApprovals(Number(e.target.value))} disabled={!!busy}>
              {Array.from({ length: SOURCE_LIMITS.maxApprovals + 1 }, (_, n) => <option key={n} value={n}>{n}</option>)}
            </select>
            {approvals !== null && approvals !== required ? <button type="button" className="btn sm" disabled={!!busy} onClick={async () => { const r = await run('settings', () => sourceApi.settings(projectId, approvals, newRequestKey()), () => `Integration now needs ${approvals} approval${approvals === 1 ? '' : 's'}.`); failNote(r); if (!r) setApprovals(null); }}>Save</button> : <span className="faint tiny">A revised proposal is always reviewed again.</span>}
          </div> : st ? <div className="faint tiny src-policy">Integration needs {required} approval{required === 1 ? '' : 's'} on a proposal’s current revision, and no open request for changes.</div> : null}
          {st && !st.accepted ? <div className="src-init">
            {rights.integrateRole && detail?.thisDeviceHosts && attached && st.checkout?.repo
              ? <><p>Name the project’s accepted source: the checkout’s current commit {st.checkout.head ? <Oid oid={st.checkout.head} /> : null}{st.checkout.branch ? <> on <code>{st.checkout.branch}</code></> : null} becomes the revision every proposal is measured against. Nothing in the folder is changed.</p>
                <button type="button" className="btn primary sm" disabled={!!busy || !st.checkout.head} onClick={async () => failNote(await run('init', () => sourceApi.init(projectId, newRequestKey()), (r) => `The accepted source is ${shortOid(r.commit)}.`))}>Use {shortOid(st.checkout.head)} as the accepted source</button></>
              : <p className="faint">The host has not named the project’s accepted source yet. Once its owner or a maintainer does, proposals can be made against it.</p>}
          </div> : null}
        </section>

        {/* -------------------------------------------------- what the person should know now */}
        {disconnected && projectState ? <div className="shp-banner" role="status"><CircleAlert size={14} aria-hidden /><span><b>{projectState.label}.</b> What is shown is what this PC last received from the host. {detail?.thisDeviceHosts ? '' : 'Changes you make wait on this PC until the host is reachable, and are not accepted until then.'}</span></div> : null}
        {st?.journal ? <div className="shp-banner" role="status"><LoaderCircle size={14} aria-hidden className="src-spin" /><span><b>An integration is being finished on this PC.</b> The accepted revision shown is the last complete one. It changes only once the whole change is in. Actions wait until then.</span></div> : null}
        {busy === 'integrate' ? <div className="shp-banner src-running" role="status" aria-live="polite"><LoaderCircle size={14} aria-hidden className="src-spin" /><span><b>Integrating{view ? ` revision ${view.rev} of “${view.title}”` : ''}…</b> The accepted revision stays at <code>{shortOid(st?.accepted?.commit)}</code> until the whole change is in. Nothing half-applied is ever shown.</span></div> : null}
        {busy === 'rebase' ? <div className="shp-banner src-running" role="status" aria-live="polite"><LoaderCircle size={14} aria-hidden className="src-spin" /><span><b>Rebasing onto the accepted revision…</b></span></div> : null}
        {notes.map((n) => n.refusal ? <RefusalNote key={n.id} r={n.refusal} onDismiss={() => dismiss(n.id)} />
          : <div key={n.id} className={`shp-banner src-note ${n.tone}`} role="status"><span className="grow">{n.text}</span><button type="button" className="btn ghost sm" onClick={() => dismiss(n.id)}>Dismiss</button></div>)}
        {project.error && !detail ? <RefusalNote r={sourceRefusalOf(new Error(project.error))} onRetry={() => detailQuery(projectId).refresh()} /> : null}
        {firstError ? <RefusalNote r={firstError} onRetry={() => refreshSource(projectId)} /> : null}
        {status.error && st ? <p className="shp-stale">Could not read the source again ({status.error}). Showing what was read before.</p> : null}

        {/* -------------------------------------------------- the queue and one proposal */}
        {loading ? <p className="shp-quiet" role="status">Reading the project’s source…</p> : null}
        {st ? <div className="src-body">
          {queue.error && !list ? <RefusalNote r={sourceRefusalOf(lastFailure('proposals', projectId) ?? new Error(queue.error))} onRetry={() => proposalsQuery(projectId).refresh()} />
            : !list ? <p className="shp-quiet" role="status">Reading the proposals…</p>
              : <Queue proposals={list} filter={filter} selected={selected} requiredApprovals={required} people={people} replica={detail?.role === 'replica'} truncated={!!queue.data?.next}
                onFilter={(f) => setFilter(f)} onSelect={(id) => { setSelected(id); prop.pickRev(null); setConflicts(null); }} />}
          <div className="src-main">
            {!selected ? <p className="shp-quiet">{list?.length ? 'Choose a proposal to review it.' : !st.accepted ? 'Nothing to review yet. Proposals are made once the project has an accepted source revision.' : rights.propose ? 'Nothing to review yet. Propose a change from your checkout and it appears here for the others.' : 'Nothing to review yet.'}</p>
              : prop.error && !view ? <RefusalNote r={prop.error} onRetry={() => void prop.reload()} />
                : !view ? <p className="shp-quiet" role="status">Reading the proposal…</p>
                  : handlers ? <ProposalView view={view} shownRev={shownRev} people={people} me={me} rights={rights} attached={attached} requiredApprovals={required} journal={!!st.journal} busy={busy}
                    acceptedCommit={st.accepted?.commit ?? null} diff={prop.diff} more={prop.more} mode={mode} conflicts={conflicts?.proposalId === view.proposalId ? conflicts.list : null} taskTitle={taskTitle}
                    onMode={setMode} onRev={prop.pickRev} onMore={prop.readMore} onRetryDiff={prop.retryDiff} onDismissConflicts={() => setConflicts(null)} {...handlers} /> : null}
          </div>
        </div> : null}
      </div>
    </div>

    {dialog?.kind === 'propose' ? <ProposeDialog projectId={projectId} checkout={st?.checkout ?? null} attached={attached} accepted={st?.accepted ?? null} onClose={() => setDialog(null)}
      onDone={(id, pending) => { refreshSource(projectId); if (id) { setFilter('open'); setSelected(id); } if (pending) note({ text: 'Your proposal was sent to the host and is not accepted yet. It appears in the queue once the host has it.', tone: 'pending', ...(id ? { proposalId: id } : {}) }); }} /> : null}
    {dialog?.kind === 'revise' && view ? <ProposeDialog projectId={projectId} revise={{ proposalId: view.proposalId, title: view.title, rev: view.rev }} checkout={st?.checkout ?? null} attached={attached} accepted={st?.accepted ?? null} onClose={() => setDialog(null)}
      onDone={() => { refreshSource(projectId); prop.pickRev(null); void prop.reload(); }} /> : null}
    {dialog?.kind === 'fetch' && view ? <FetchDialog projectId={projectId} proposal={{ proposalId: view.proposalId, rev: shownRev, title: view.title }} suggested={fetchBranchName(view.proposalId, shownRev)} attached={attached} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'fetch-accepted' ? <FetchDialog projectId={projectId} suggested="" attached={attached} onClose={() => setDialog(null)} /> : null}
    {dialog?.kind === 'reject' && view ? <RejectDialog title={view.title} onClose={() => setDialog(null)} onReject={(reason) => run('reject', () => sourceApi.reject(projectId, view.proposalId, reason, newRequestKey()), () => `Rejected “${view.title}”.`)} /> : null}
    {dialog?.kind === 'withdraw' && view ? <ConfirmDialog title={`Withdraw “${view.title}”?`} confirm="Withdraw" danger onClose={() => setDialog(null)}
      onConfirm={() => { void run('withdraw', () => sourceApi.withdraw(projectId, view.proposalId, newRequestKey()), () => `Withdrew “${view.title}”.`).then(failNote); }}>
      <p>It is no longer reviewed or integrated. It is kept, with its reviews, comments and content. You can propose the change again later.</p>
    </ConfirmDialog> : null}
    {dialog?.kind === 'integrate' && view ? <ConfirmDialog title="Integrate into the accepted source?" confirm={`Integrate revision ${view.rev}`} onClose={() => setDialog(null)} onConfirm={() => void integrate()}>
      <IntegrateBody title={view.title} rev={view.rev} accepted={st?.accepted?.commit ?? null} />
    </ConfirmDialog> : null}
  </div>;
}
