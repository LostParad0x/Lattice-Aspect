import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { CircleAlert } from 'lucide-react';
import { SOURCE_LIMITS } from '@shared/collab/source';
import type { RoomTaskView } from '@shared/collab/room';
import { Modal } from '../../components/ui';
import { newRequestKey } from '../api';
import { sourceApi, type CheckoutState, type FetchAnswer, type ProposalFrom } from './api';
import { branchProblem, issueProblem, sourceRefusalOf, textProblem, writtenWords, type SourceRefusal } from './flows';
import { Oid, RefusalNote } from './parts';
import { checkoutWarnings, shortOid } from './words';

/**
 * The source tab's dialogs (package P2): propose (and update a proposal from the checkout), fetch into a local branch,
 * reject, and the confirmations. Each keeps one request key for as long as it is open, so pressing again after a lost
 * answer makes nothing twice. Modal traps focus, closes on Escape and gives focus back to what opened it.
 */

function Field({ label, children, hint, id, problem }: { label: string; children: ReactNode; hint?: ReactNode; id: string; problem?: string | null }) {
  return <div className="field">
    <label className="label" htmlFor={id}>{label}</label>
    {children}
    {problem ? <p id={`${id}-hint`} className="tiny sy-warn" aria-live="polite">{problem}</p> : hint ? <p id={`${id}-hint`} className="tiny faint">{hint}</p> : null}
  </div>;
}

function Warnings({ list }: { list: Array<{ text: string; blocks: boolean }> }) {
  if (!list.length) return null;
  return <ul className="src-warns" aria-label="About this checkout">{list.map((w) => <li key={w.text} className={w.blocks ? 'blocks' : ''}><CircleAlert size={12} aria-hidden /> {w.text}</li>)}</ul>;
}

/** What a change answered, said once it is done: accepted, or on its way to the host. */
export function DoneNote({ text, pending, notes }: { text: string; pending: boolean; notes?: string[] }) {
  return <div className={`src-done${pending ? ' pending' : ''}`} role="status" aria-live="polite">
    <p><b>{text}</b></p>
    {notes?.length ? <ul>{notes.map((n) => <li key={n}>{n}</li>)}</ul> : null}
  </div>;
}

// ---------------------------------------------------------------- propose, or update a proposal from the checkout

export interface ProposeDialogProps {
  projectId: string;
  /** Updating an existing proposal (a new revision from the checkout) rather than making one. */
  revise?: { proposalId: string; title: string; rev: number };
  checkout: CheckoutState | null;
  attached: boolean;
  accepted: { commit: string } | null;
  onClose: () => void;
  onDone: (proposalId: string | null, pending: boolean) => void;
}

export function ProposeDialog({ projectId, revise, checkout, attached, accepted, onClose, onDone }: ProposeDialogProps) {
  const [kind, setKind] = useState<'branch' | 'working'>(checkout && checkout.dirty > 0 && !revise ? 'working' : 'branch');
  const [branch, setBranch] = useState(checkout?.branch ?? '');
  const [title, setTitle] = useState(revise?.title ?? '');
  const [body, setBody] = useState('');
  const [task, setTask] = useState('');
  const [issue, setIssue] = useState('');
  const [tasks, setTasks] = useState<RoomTaskView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<SourceRefusal | null>(null);
  const [done, setDone] = useState<{ text: string; pending: boolean; notes: string[]; id: string | null } | null>(null);
  const key = useRef(newRequestKey());
  const ids = { kind: useId(), branch: useId(), title: useId(), body: useId(), task: useId(), issue: useId() };
  useEffect(() => {
    if (revise) return;
    let live = true;
    sourceApi.tasks(projectId).then((r) => { if (live) setTasks(r.tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled')); }, () => { if (live) setTasks([]); });
    return () => { live = false; };
  }, [projectId, revise]);
  const warnings = checkoutWarnings(checkout, attached, accepted, kind);
  const branchBad = kind === 'branch' ? branchProblem(branch) : null;
  const titleBad = revise ? (title ? textProblem(title, SOURCE_LIMITS.titleChars, true) : null) : textProblem(title, SOURCE_LIMITS.titleChars, true);
  const bodyBad = textProblem(body, SOURCE_LIMITS.bodyChars, false);
  const issueBad = issueProblem(issue);
  const blocked = warnings.some((w) => w.blocks) || !!branchBad || !!titleBad || !!bodyBad || !!issueBad;
  const from: ProposalFrom = kind === 'branch' ? { kind: 'branch', branch: branch.trim() } : { kind: 'working' };
  const send = async () => {
    setBusy(true); setProblem(null);
    try {
      if (revise) {
        const r = await sourceApi.revise(projectId, revise.proposalId, { from, ...(title.trim() && title !== revise.title ? { title: title.trim() } : {}), ...(body.trim() ? { body } : {}), requestKey: key.current });
        const w = writtenWords(r);
        setDone({ text: `Revision ${r.rev}. ${w.text}${r.stale ? ' It is not based on the accepted revision, so it needs a rebase before it can be integrated.' : ''} Reviews start again on the new revision.`, pending: w.pending, notes: r.notes, id: revise.proposalId });
      } else {
        const r = await sourceApi.propose(projectId, { from, title: title.trim(), body, links: { task: task || null, issue: issue.trim() || null }, requestKey: key.current });
        const w = writtenWords(r);
        setDone({ text: `Proposed. ${w.text}${r.stale ? ' It is not based on the accepted revision, so it needs a rebase before it can be integrated.' : ''}`, pending: w.pending, notes: r.notes, id: r.proposalId });
      }
    } catch (e) { setProblem(sourceRefusalOf(e)); } finally { setBusy(false); }
  };
  const footer = done
    ? <button type="button" className="btn primary" onClick={() => { onDone(done.id, done.pending); onClose(); }}>{revise ? 'Done' : 'Show the proposal'}</button>
    : <><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button type="button" className="btn primary" onClick={() => void send()} disabled={busy || blocked}>{busy ? (revise ? 'Updating…' : 'Proposing…') : revise ? 'Update the proposal' : 'Propose'}</button></>;
  return <Modal title={revise ? `Update “${revise.title}” from your checkout` : 'Propose a change'} onClose={onClose} footer={footer}>
    {done ? <DoneNote text={done.text} pending={done.pending} notes={done.notes} /> : <div className="shp-form src-form">
      <p className="faint">{revise
        ? `This makes revision ${revise.rev + 1} from your checkout. Approvals and requests for changes on revision ${revise.rev} no longer count.`
        : <>The change is measured against the project’s accepted revision {accepted ? <Oid oid={accepted.commit} /> : 'none yet'}. Only the change travels to the other members: never your .git folder, hooks, settings or credentials.</>}</p>
      <fieldset className="src-from">
        <legend className="label">Propose from</legend>
        <label className="src-radio"><input type="radio" name={ids.kind} checked={kind === 'branch'} onChange={() => setKind('branch')} /> <span><b>A branch</b>: its commits, as they are. Uncommitted changes are left out.</span></label>
        <label className="src-radio"><input type="radio" name={ids.kind} checked={kind === 'working'} onChange={() => setKind('working')} /> <span><b>Working changes</b>: the checkout as it is now, tracked and new files alike (ignored files are not). {checkout ? `${checkout.dirty} uncommitted change${checkout.dirty === 1 ? '' : 's'} now.` : ''} Your own staging is not touched.</span></label>
      </fieldset>
      {kind === 'branch' ? <Field id={ids.branch} label="Branch" problem={branch ? branchBad : null} hint={checkout?.branch ? `The checked-out branch is ${checkout.branch}.` : 'The checkout is not on a branch now.'}>
        <input id={ids.branch} className="input" value={branch} onChange={(e) => setBranch(e.target.value)} spellCheck={false} aria-describedby={`${ids.branch}-hint`} aria-invalid={branch && branchBad ? true : undefined} />
      </Field> : null}
      <Warnings list={warnings} />
      <Field id={ids.title} label={revise ? 'Title (leave as it is to keep it)' : 'Title'} problem={title ? titleBad : null}>
        <input id={ids.title} className="input" value={title} maxLength={SOURCE_LIMITS.titleChars + 20} onChange={(e) => setTitle(e.target.value)} aria-describedby={`${ids.title}-hint`} />
      </Field>
      <Field id={ids.body} label={revise ? 'What changed in this revision (optional)' : 'Description (optional)'} problem={bodyBad}>
        <textarea id={ids.body} className="textarea" rows={4} value={body} onChange={(e) => setBody(e.target.value)} aria-describedby={`${ids.body}-hint`} />
      </Field>
      {!revise ? <div className="src-links">
        <Field id={ids.task} label="Shared task it answers (optional)" hint={tasks === null ? 'Reading the project’s tasks…' : tasks.length ? undefined : 'No open shared tasks.'}>
          <select id={ids.task} className="input" value={task} onChange={(e) => setTask(e.target.value)} disabled={!tasks?.length}>
            <option value="">None</option>
            {tasks?.map((t) => <option key={t.taskId} value={t.taskId}>{t.title}</option>)}
          </select>
        </Field>
        <Field id={ids.issue} label="Issue key on your board (optional)" problem={issueBad} hint="Shown to others as a label: your Issues board stays yours.">
          <input id={ids.issue} className="input" value={issue} onChange={(e) => setIssue(e.target.value)} spellCheck={false} placeholder="LA-42" aria-describedby={`${ids.issue}-hint`} />
        </Field>
      </div> : null}
      {problem ? <RefusalNote r={problem} /> : null}
    </div>}
  </Modal>;
}

// ---------------------------------------------------------------- fetch into a local branch (or the accepted revision here)

export interface FetchDialogProps {
  projectId: string;
  /** A proposal's revision; absent for the accepted revision. */
  proposal?: { proposalId: string; rev: number; title: string };
  suggested: string;
  attached: boolean;
  onClose: () => void;
}

export function FetchDialog({ projectId, proposal, suggested, attached, onClose }: FetchDialogProps) {
  const [branch, setBranch] = useState(suggested);
  const [worktree, setWorktree] = useState('');
  const [busy, setBusy] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [problem, setProblem] = useState<SourceRefusal | null>(null);
  const [done, setDone] = useState<FetchAnswer | null>(null);
  const ids = { branch: useId(), wt: useId() };
  useEffect(() => {
    if (!busy) return;
    setSeconds(0);
    const t = window.setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [busy]);
  const optional = !proposal;
  const bad = optional && !branch ? null : branchProblem(branch);
  const send = async () => {
    setBusy(true); setProblem(null);
    try {
      setDone(proposal
        ? await sourceApi.fetchProposal(projectId, proposal.proposalId, { rev: proposal.rev, branch: branch.trim(), ...(worktree.trim() ? { worktree: worktree.trim() } : {}) })
        : await sourceApi.fetchAccepted(projectId, branch.trim() || undefined));
    } catch (e) { setProblem(sourceRefusalOf(e)); } finally { setBusy(false); }
  };
  const footer = done ? <button type="button" className="btn primary" onClick={onClose}>Done</button>
    : <><button type="button" className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button><button type="button" className="btn primary" onClick={() => void send()} disabled={busy || !!bad || !attached}>{busy ? 'Fetching…' : 'Fetch'}</button></>;
  return <Modal title={proposal ? `Fetch “${proposal.title}” into a local branch` : 'Fetch the accepted revision'} onClose={busy ? () => undefined : onClose} footer={footer}>
    {done ? <div className="src-done" role="status" aria-live="polite">
      <p><b>{done.branch ? <>Fetched into the branch <code>{done.branch}</code>.</> : <>The accepted revision is in this checkout.</>}</b></p>
      <dl className="sy-dl">
        <dt>Commit</dt><dd><Oid oid={done.commit} /></dd>
        {done.branch ? <><dt>Branch</dt><dd><code>{done.branch}</code></dd></> : null}
        {done.worktree ? <><dt>Worktree</dt><dd><code>{done.worktree}</code></dd></> : null}
      </dl>
      {done.notes.length ? <ul>{done.notes.map((n) => <li key={n}>{n}</li>)}</ul> : null}
      <p className="faint">Nothing was checked out: your working tree and current branch are as they were.</p>
    </div> : <div className="shp-form src-form">
      <p className="faint">{proposal
        ? `Revision ${proposal.rev} is made into a new local branch, checked against the project’s record. If this PC does not have the content yet, it is fetched from the host first. Your working tree and current branch are not touched.`
        : 'The accepted revision is rebuilt in this checkout, commit by commit, each checked against the project’s record. Optionally a branch is made (or moved forward) to it. Nothing is checked out.'}</p>
      {!attached ? <p className="sy-warn">This shared project is not attached to a folder on this PC, so there is no checkout to fetch into.</p> : null}
      <div className="field">
        <label className="label" htmlFor={ids.branch}>{optional ? 'Branch (optional)' : 'New branch'}</label>
        <input id={ids.branch} className="input" value={branch} onChange={(e) => setBranch(e.target.value)} spellCheck={false} disabled={busy} aria-describedby={`${ids.branch}-hint`} aria-invalid={bad ? true : undefined} />
        <p id={`${ids.branch}-hint`} className={`tiny ${bad ? 'sy-warn' : 'faint'}`} aria-live="polite">{bad ?? (optional ? 'Leave it empty to only bring the commits into this checkout.' : 'A branch that already exists is refused unless it already names this commit.')}</p>
      </div>
      {proposal ? <div className="field">
        <label className="label" htmlFor={ids.wt}>Also make a worktree at (optional)</label>
        <input id={ids.wt} className="input" value={worktree} onChange={(e) => setWorktree(e.target.value)} spellCheck={false} disabled={busy} placeholder={'D:\\Projects\\project-review'} aria-describedby={`${ids.wt}-hint`} />
        <p id={`${ids.wt}-hint`} className="tiny faint">A new folder with the branch checked out, beside your checkout, to try the change without touching your own work.</p>
      </div> : null}
      {busy ? <div className="src-progress" role="status" aria-live="polite">
        <span className="shp-tone busy"><i aria-hidden />Fetching… {seconds} s</span>
        <p className="faint">{proposal ? 'Getting the content from the host if this PC lacks it, checking it against the project’s record, then making the branch.' : 'Rebuilding each accepted commit and checking it against the project’s record.'} This can take up to a minute.</p>
      </div> : null}
      {problem ? <RefusalNote r={problem} /> : null}
    </div>}
  </Modal>;
}

// ---------------------------------------------------------------- reject, and the plain confirmations

export function RejectDialog({ title, onClose, onReject }: { title: string; onClose: () => void; onReject: (reason: string) => Promise<SourceRefusal | null> }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<SourceRefusal | null>(null);
  const id = useId();
  const bad = textProblem(reason, SOURCE_LIMITS.reasonChars, false);
  const send = async () => { setBusy(true); const r = await onReject(reason); setBusy(false); if (r) setProblem(r); else onClose(); };
  return <Modal title={`Reject “${title}”`} onClose={onClose} footer={<><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button type="button" className="btn danger" onClick={() => void send()} disabled={busy || !!bad}>{busy ? 'Rejecting…' : 'Reject'}</button></>}>
    <div className="shp-form src-form">
      <p className="faint">It is not integrated. The proposal is kept, with its reviews, comments and content, and anyone can read why.</p>
      <div className="field">
        <label className="label" htmlFor={id}>Why (seen by every member)</label>
        <textarea id={id} className="textarea" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} aria-describedby={`${id}-hint`} />
        <p id={`${id}-hint`} className={`tiny ${bad ? 'sy-warn' : 'faint'}`}>{bad ?? 'Optional, at most 1,000 characters.'}</p>
      </div>
      {problem ? <RefusalNote r={problem} /> : null}
    </div>
  </Modal>;
}

export function ConfirmDialog({ title, children, confirm, danger, onClose, onConfirm }: { title: string; children: ReactNode; confirm: string; danger?: boolean; onClose: () => void; onConfirm: () => void }) {
  return <Modal title={title} onClose={onClose} footer={<><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button type="button" className={`btn ${danger ? 'danger' : 'primary'}`} data-autofocus onClick={() => { onConfirm(); onClose(); }}>{confirm}</button></>}>
    <div className="shp-form src-form">{children}</div>
  </Modal>;
}

/** The integration's confirmation: what moves and what does not. */
export function IntegrateBody({ title, rev, accepted }: { title: string; rev: number; accepted: string | null }) {
  return <>
    <p>Integrate revision {rev} of “{title}” into the project’s accepted source?</p>
    <ul className="src-plain">
      <li>The accepted revision moves from <Oid oid={accepted} /> to a new commit made from it. Every member rebuilds the same commit.</li>
      <li>Nobody’s working tree, staging or checked-out branch is written, this PC’s included: the accepted revision is a reference you check out or merge.</li>
      <li>It is all or nothing: if anything stops it, the accepted revision stays at <code>{shortOid(accepted)}</code>.</li>
    </ul>
  </>;
}
