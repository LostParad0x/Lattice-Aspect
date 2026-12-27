import { Bug } from 'lucide-react';
import type { TaskIssueRef } from '@shared/issues';
import { moduleOn } from '../modules';
import { openIssue } from './open';
import './issues.css';

/**
 * The issue a team task carries (TeamTask.issues), as a chip on task cards, task details, completion reports and integration
 * views (2026-11-19, package B1). Clicking it opens that issue, or focuses the panel already showing it; it changes nothing.
 * Nothing is drawn while the Issues module is off.
 */
export function IssueChips({ refs, compact, from }: { refs: readonly TaskIssueRef[] | undefined; compact?: boolean; from?: string }) {
  if (!refs?.length || !moduleOn('issues')) return null;
  const shown = refs.slice(0, compact ? 2 : 8);
  return (
    <span className="is-chips" role="list" aria-label="Linked issues">
      {shown.map((r) => (
        <button
          key={`${r.projectId}:${r.issueId}`}
          type="button"
          role="listitem"
          className="is-chip"
          title={`Open issue ${r.key}`}
          aria-label={`Open issue ${r.key}`}
          onClick={(e) => { e.stopPropagation(); openIssue(r.projectId, r.issueId, { key: r.key, ...(from ? { from } : {}) }); }}
        >
          <Bug size={11} aria-hidden />
          {r.key}
        </button>
      ))}
      {refs.length > shown.length ? <span className="faint is-chip-more">+{refs.length - shown.length}</span> : null}
    </span>
  );
}
