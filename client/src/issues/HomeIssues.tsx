import { useEffect, useState } from 'react';
import { addTally, emptyTally, type IssueStatus } from '@shared/issues';
import { moduleOn } from '../modules';
import { projectsWithOpen, useIssueCounts } from './counts';
import { homeLine, OPEN_MEANS, OPEN_ORDER, TILE_NOTE } from './count-view';
import { Legend, pressable, SegBar } from './CountCards';
import { openIssuesBoardFromHome } from './open';
import { statusLabel } from './view';
import './issue-counts.css';

/**
 * Open issues on Home (2026-11-20; the owner: "adding the issue panels as a refreshing set of panels on the home page
 * would be good, maybe showing open issues for each project or something, then you click one and it opens a workspace for
 * that project and pulls you into the issues board"; mock D). A region of Home's one composition, not a docked panel: a
 * card per project with open issues (most in the Inbox first, at most six, then "and N more"), and under them a tile per
 * open status with its total across projects. The figures are the service's counts from its indexes, read again when the
 * live stream says an issue changed while Home is shown, and not at all while it is hidden. A click is a layout action
 * (open.ts openIssuesBoardFromHome): nothing is filed, sent or started. With the module off, or no open issue anywhere, the
 * region is not drawn. No continuous motion.
 */
export const HOME_PROJECTS_MAX = 6;

/** "just now", "3 min ago", "at 14:05": when the figures were read, in the reader's own clock. */
function updated(at: number | undefined, now: number): string {
  if (!at) return '';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'updated just now';
  if (s < 3600) return `updated ${Math.floor(s / 60)} min ago`;
  return `updated at ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

export function HomeIssues() {
  const on = moduleOn('issues');
  const { data, at } = useIssueCounts(on);
  // "updated …" keeps its words true while Home stays open: a minute's tick, only while the region is drawn
  const [now, setNow] = useState(Date.now);
  const drawn = on && projectsWithOpen(data).length > 0;
  useEffect(() => {
    if (!drawn) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, [drawn, at]);
  if (!drawn || !data) return null;
  const projects = projectsWithOpen(data);
  const shown = projects.slice(0, HOME_PROJECTS_MAX);
  const more = projects.length - shown.length;
  // the totals of the projects shown here (archived projects' issues are not on Home), so every figure agrees
  const totals = projects.reduce((t, p) => addTally(t, p), emptyTally());
  const tileMax = Math.max(1, totals.open);
  const tile = (s: IssueStatus) => {
    const n = totals.byStatus[s];
    return (
      <li key={s}>
        <div className={`ic-card ic-tile ic-s-${s}${n ? '' : ' zero'}`} {...pressable(() => void openIssuesBoardFromHome({ status: s }))} title={`Open the Issues board on every project, showing ${statusLabel(s)}`} aria-label={`${statusLabel(s)}: ${n} across your projects. Open the Issues board showing ${statusLabel(s)}`}>
          <span className="ic-lbl">{statusLabel(s)}</span>
          <b className="ic-fig">{n}</b>
          <span className="ic-bar" aria-hidden><i style={{ width: `${Math.round((n / tileMax) * 100)}%` }} /></span>
          <small>{n ? TILE_NOTE[s] : 'none'}</small>
        </div>
      </li>
    );
  };
  return (
    <section className="ic-home" aria-label="Open issues">
      <div className="ic-home-head">
        <h2>Open issues</h2>
        <span title={OPEN_MEANS}>{projects.length} project{projects.length === 1 ? '' : 's'} · {totals.open} open · {updated(at, now)}</span>
      </div>
      <div className="ic-home-grid" role="list" aria-label="Open issues by project">
        {shown.map((p) => (
          <div key={p.projectId} role="listitem">
            <div className="ic-card ic-hproj" {...pressable(() => void openIssuesBoardFromHome({ projectId: p.projectId }))} title={`Open a workspace for ${p.name} with its Issues board in front. ${OPEN_MEANS}`} aria-label={`${p.name}: ${p.open} open. Open the Issues board`}>
              <div className="ic-top"><b>{p.name}</b><span className="ic-key">{p.prefix}</span></div>
              <div className="ic-figure"><b>{p.open}</b><span>open</span></div>
              <SegBar tally={p} />
              <Legend tally={p} onlyWithIssues />
              <p className="ic-go">{homeLine(p)}<em>Open the Issues board</em></p>
            </div>
          </div>
        ))}
      </div>
      {more > 0 ? <button type="button" className="ic-more" onClick={() => void openIssuesBoardFromHome({})} title="Open the Issues board on every project">and {more} more</button> : null}
      <p className="ic-home-sub">Across your projects</p>
      <ul className="ic-strip" aria-label="Open issues by status, across your projects">{OPEN_ORDER.map(tile)}</ul>
    </section>
  );
}
