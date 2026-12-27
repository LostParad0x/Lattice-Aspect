import { useState } from 'react';
import { Bug, ChevronDown, Lightbulb, MessageSquare, Paperclip, Sparkles } from 'lucide-react';
import type { IssueListItem, IssueListPage, IssuePriority, IssueStatus, IssueType } from '@shared/issues';
import { relTime } from '../components/ui';
import { BOARD_COLUMNS, PRIORITY_LABEL, statusLabel, TYPE_LABEL } from './view';
import { useGlideRef } from '../ui/glide';

/**
 * Triage, drawn from a list page (2026-11-19, package B1): the searchable list and the board by status. Both come from the
 * same paged query (never a whole project); the board's column counts are the service's counts for the whole query, so a
 * column says how many there are even before every card is loaded. A board move changes the issue's status through the
 * transition route and nothing else.
 */

const TYPE_ICON: Record<IssueType, typeof Bug> = { bug: Bug, idea: Lightbulb, improvement: Sparkles, general: MessageSquare };
// an open attempt says only that an attempt exists (a reopen makes one, as does Work on this, whose task waits unstarted):
// "being worked on" claimed work no record shows (package G's look at the built page)
const ATTEMPT: Record<string, string> = { open: 'Attempt open', reported: 'Fix reported', failed: 'Fix failed', superseded: 'Superseded' };

export function TypeMark({ type }: { type: IssueType }) {
  const Icon = TYPE_ICON[type];
  return <span className={`is-type t-${type}`} title={TYPE_LABEL[type]}><Icon size={12} aria-hidden /><span className="is-type-word">{TYPE_LABEL[type]}</span></span>;
}
export function PriorityMark({ priority }: { priority: IssuePriority }) {
  if (priority === 'none') return null;
  return <span className={`is-prio p-${priority}`} title={`Priority: ${PRIORITY_LABEL[priority]}`}><i aria-hidden className="is-prio-bars" />{PRIORITY_LABEL[priority]}</span>;
}
export function StatusMark({ status }: { status: IssueStatus }) {
  return <span className={`is-status s-${status} ic-s-${status}`}>{statusLabel(status)}</span>;
}

export interface RowsProps { items: IssueListItem[]; selected?: string; showProject: boolean; onOpen: (i: IssueListItem) => void }
/** The list: one row per issue, its key, title, type, priority, status, project (all projects) and freshness. */
export function ListRows({ items, selected, showProject, onOpen }: RowsProps) {
  // one gliding highlight over the rows (UI package 3); the selected row keeps its own look
  const glide = useGlideRef({ rows: '.is-row', className: 'g-row' });
  return (
    <ul className="is-rows" aria-label="Issues" ref={glide}>
      {items.map((i) => (
        <li key={i.id}>
          <button className={`is-row${i.id === selected ? ' sel' : ''}`} aria-current={i.id === selected ? 'true' : undefined} onClick={() => onOpen(i)}>
            <span className="is-row-key">{i.key}</span>
            <span className="is-row-title">{i.title}</span>
            <span className="is-row-meta">
              <TypeMark type={i.type} />
              <PriorityMark priority={i.priority} />
              {i.attempt && i.attempt !== 'superseded' ? <span className={`is-attempt a-${i.attempt}`}>{ATTEMPT[i.attempt]}</span> : null}
              {i.evidence ? <span className="is-ev" title={`${i.evidence} piece${i.evidence === 1 ? '' : 's'} of evidence`}><Paperclip size={11} aria-hidden />{i.evidence}</span> : null}
              {showProject ? <span className="is-proj" title={`Project: ${i.projectName}`}>{i.projectName}</span> : null}
              <StatusMark status={i.status} />
              <span className="faint is-when" title={i.updatedAt}>{relTime(i.updatedAt)}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export interface BoardProps { page: IssueListPage; showProject: boolean; selected?: string; busy?: string; onOpen: (i: IssueListItem) => void; onMove: (i: IssueListItem, to: IssueStatus) => void; columns?: readonly IssueStatus[] }
/**
 * The board: a column per status with the service's count. A card moves by dragging it to another column, or with its
 * "Move to" menu (the keyboard's way); either asks for a reason first where the move needs one.
 */
export function Board({ page, showProject, selected, busy, onOpen, onMove, columns = BOARD_COLUMNS }: BoardProps) {
  const [over, setOver] = useState<IssueStatus>();
  return (
    <div className="is-board" role="list" aria-label="Board by status">
      {columns.map((col) => {
        const cards = page.items.filter((i) => i.status === col);
        const count = page.counts.byStatus[col] ?? 0;
        return (
          <section
            key={col}
            role="listitem"
            className={`is-col s-${col} ic-s-${col}${over === col ? ' over' : ''}`}
            aria-label={`${statusLabel(col)}: ${count}`}
            onDragOver={(e) => { if ([...e.dataTransfer.types].includes('application/x-aos-issue')) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (over !== col) setOver(col); } }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(undefined); }}
            onDrop={(e) => {
              setOver(undefined);
              const id = e.dataTransfer.getData('application/x-aos-issue');
              const item = page.items.find((i) => i.id === id);
              if (item && item.status !== col) { e.preventDefault(); onMove(item, col); }
            }}
          >
            <header className="is-col-head"><StatusMark status={col} /><span className="is-col-count">{count}</span></header>
            <div className="is-col-body">
              {cards.map((i) => (
                <article
                  key={i.id}
                  className={`is-card${i.id === selected ? ' sel' : ''}${busy === i.id ? ' busy' : ''}`}
                  draggable={busy !== i.id}
                  onDragStart={(e) => { e.dataTransfer.setData('application/x-aos-issue', i.id); e.dataTransfer.effectAllowed = 'move'; }}
                  aria-label={`${i.key} ${i.title}`}
                >
                  <button className="is-card-open" onClick={() => onOpen(i)}>
                    <span className="is-row-key">{i.key}</span>
                    <span className="is-card-title">{i.title}</span>
                  </button>
                  <div className="is-card-meta">
                    <TypeMark type={i.type} />
                    <PriorityMark priority={i.priority} />
                    {i.attempt === 'reported' ? <span className="is-attempt a-reported">{ATTEMPT.reported}</span> : null}
                    {showProject ? <span className="is-proj">{i.projectName}</span> : null}
                    <span className="grow" />
                    <label className="is-move">
                      <span className="sr-only">Move {i.key} to</span>
                      <select value="" disabled={busy === i.id} onChange={(e) => { const to = e.target.value as IssueStatus; if (to) onMove(i, to); }} aria-label={`Move ${i.key} to another status`}>
                        <option value="">Move…</option>
                        {columns.filter((c) => c !== i.status).map((c) => <option key={c} value={c}>{statusLabel(c)}</option>)}
                      </select>
                      <ChevronDown size={11} aria-hidden />
                    </label>
                  </div>
                </article>
              ))}
              {count > cards.length ? <p className="faint is-col-more">{count - cards.length} more not loaded</p> : null}
              {!count ? <p className="faint is-col-empty">None</p> : null}
            </div>
          </section>
        );
      })}
    </div>
  );
}
