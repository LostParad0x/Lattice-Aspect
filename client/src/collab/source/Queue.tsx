import { FileDiff, GitPullRequestArrow, MessageSquareText } from 'lucide-react';
import type { SourceProposalSummary } from '@shared/collab/source';
import { onListKeyDown } from '../../components/ui';
import { ActorLabel, ProposalTag, When, type People } from './parts';
import { QUEUE_FILTERS, approvalWords, inFilter, proposalState, type QueueFilter } from './words';

/**
 * The proposal queue (package P2): each proposal with its state in words, author, revision, files, approvals and threads.
 * A listbox: arrow keys move between proposals, Enter or Space opens one. Pure: everything comes in as props.
 */
export interface QueueProps {
  proposals: SourceProposalSummary[];
  filter: QueueFilter;
  selected: string | null;
  requiredApprovals: number;
  people: People;
  /** This PC holds the project as a replica: proposals from before it joined (or before a fresh snapshot) are on the host. */
  replica: boolean;
  truncated: boolean;
  onFilter: (f: QueueFilter) => void;
  onSelect: (proposalId: string) => void;
}

export function Queue({ proposals, filter, selected, requiredApprovals, people, replica, truncated, onFilter, onSelect }: QueueProps) {
  const shown = proposals.filter((p) => inFilter(p, filter)).sort((a, b) => b.updatedAt - a.updatedAt);
  const count = (f: QueueFilter) => proposals.filter((p) => inFilter(p, f)).length;
  return <section className="src-queue" aria-label="Proposals">
    <div className="src-filters" role="radiogroup" aria-label="Which proposals">
      {QUEUE_FILTERS.map((f) => <button key={f.id} type="button" role="radio" aria-checked={filter === f.id} className={`src-chip${filter === f.id ? ' on' : ''}`} onClick={() => onFilter(f.id)}>{f.label} <span className="src-count">{count(f.id)}</span></button>)}
    </div>
    {!shown.length
      ? <p className="shp-quiet">{proposals.length ? 'No proposals here. Another filter shows the rest.' : 'No proposals yet. Propose a change from your checkout to start the queue.'}</p>
      : <ul className="src-list" role="listbox" aria-label="Proposals" onKeyDown={onListKeyDown}>
        {shown.map((p) => {
          const st = proposalState(p), on = p.proposalId === selected;
          return <li key={p.proposalId} role="option" aria-selected={on} tabIndex={on || (!selected && p === shown[0]) ? 0 : -1} className={`src-item${on ? ' sel' : ''}`}
            onClick={() => onSelect(p.proposalId)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(p.proposalId); } }}>
            <div className="src-item-head"><GitPullRequestArrow size={13} aria-hidden /><b>{p.title}</b></div>
            <div className="src-item-meta"><ProposalTag state={st} /><span>revision {p.rev}</span>{p.status === 'open' ? <span>{approvalWords(p.approvals, requiredApprovals)}</span> : null}</div>
            <div className="src-item-meta">
              <ActorLabel actor={p.author} people={people} />
            </div>
            <div className="src-item-meta faint">
              <span><FileDiff size={11} aria-hidden /> {p.files} file{p.files === 1 ? '' : 's'}</span>
              {p.threads ? <span><MessageSquareText size={11} aria-hidden /> {p.threads} thread{p.threads === 1 ? '' : 's'}</span> : null}
              {p.content === 'missing' && p.status === 'open' ? <span>content not on this PC yet</span> : null}
              <When at={p.updatedAt} />
            </div>
          </li>;
        })}
      </ul>}
    {truncated ? <p className="faint src-foot">More proposals exist than this list holds. The oldest are not shown.</p> : null}
    {replica ? <p className="faint src-foot">This PC holds the proposals made since it joined. Older ones, and anything from before a fresh copy, are on the host.</p> : null}
  </section>;
}
