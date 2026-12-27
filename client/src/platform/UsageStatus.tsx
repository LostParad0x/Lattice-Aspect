import { CalendarClock, CircleAlert } from 'lucide-react';
import { dock } from '../workspaces/dock';
import { useWorkspaces } from '../workspaces/store';
import { cancelUsageFocus, requestUsageFocus, useCrewUsage } from './hooks';
import { agoText, usageSummary } from './usage-view';
import type { CrewUsageReport } from '@shared/platform';
import '../panels/platform.css';

/**
 * Where each member's figure comes from (P4, 2026-11-05), for the tooltip: the weekly window's own source when the
 * provider's readings come from more than one place ("Claude Code status line"), otherwise the member's, with its age.
 */
export function sourceLines(report: CrewUsageReport, now: number): string[] {
  if (!report.crew.length) return [];
  return [
    'Where each figure comes from:',
    ...report.crew.map((m) => {
      const who = m.platform && m.platform !== m.name ? `${m.name} (${m.platform})` : m.name;
      if (m.state === 'unknown') return `${who}: not reported to this PC`;
      const w = m.weekly;
      const ago = agoText(w?.observedAt ?? m.observedAt, now);
      return `${who}: ${(w?.source ?? m.source).replace(/\.+$/, '')}${ago ? `, read ${ago}` : ''}`;
    }),
  ];
}

/**
 * The status bar's weekly readout (the owner, 2026-10-24: weekly usage remaining and each provider's reset, always in view):
 * the first member whose provider reported a weekly figure, then, on a wide window, its reset, a second member and how
 * many are unknown. A click opens the System panel at Usage and limits (opening a panel starts nothing). The status
 * bar's items shrink and clip when it is full, and a clipped figure would misread ("Codex 9"), so the readout steps
 * back by width instead (platform.css, measured 2026-10-24): crowded is true while the focused editor's items show.
 */
export function UsageStatus({ crowded = false }: { crowded?: boolean }) {
  const { data, error } = useCrewUsage();
  const canOpen = useWorkspaces((s) => !!s.activeId);
  if (!data && !error) return null;

  const now = Date.now();
  const s = data ? usageSummary(data, now) : undefined;
  const [first, second] = s?.known ?? [];
  const failed = error ? `The latest read failed: ${error.replace(/\.+$/, '')}` : undefined;
  const title = [
    failed ? `${failed}.` : undefined,
    data ? `Weekly usage as each provider reports it for the account signed in on this PC (report from ${agoText(data.checkedAt, now) ?? 'an unknown time'}):` : undefined,
    ...(s?.lines ?? []),
    ...(data ? sourceLines(data, now) : []),
    canOpen ? 'Click for Usage and limits in the System panel.' : undefined,
  ]
    .filter(Boolean)
    .join('\n');

  let text: string;
  let more = '';
  if (!data) text = 'Usage not read';
  else if (!data.crew.length) text = 'No agent connected';
  else if (!first) text = 'Weekly usage unknown';
  else {
    text = `${first.text}${first.stale ? ' · stale' : ''}`;
    more = [first.reset, second ? `${second.text}${second.stale ? ' · stale' : ''}` : undefined, s!.unknown.length ? `${s!.unknown.length} unknown` : undefined].filter(Boolean).join(' · ');
  }
  const label = `Weekly usage: ${text}${more ? `, ${more}` : ''}${failed ? `. ${failed}` : ''}`;
  const body = (
    <>
      {error ? <CircleAlert size={12} aria-hidden /> : <CalendarClock size={12} aria-hidden />}
      <span className={`pf-st-fig${first?.tone ? ` ${first.tone}` : ''}${!first || first.stale ? ' quiet' : ''}`}>{text}</span>
      {more ? <span className="pf-st-more">· {more}</span> : null}
    </>
  );
  const cls = `ide-st-item pf-st-usage${error ? ' unread' : ''}${crowded ? ' crowded' : ''}`;
  if (!canOpen)
    return (
      <span className={cls} title={title}>
        {body}
      </span>
    );
  return (
    <button
      className={cls}
      title={title}
      aria-label={`${label}. Opens Usage and limits in the System panel.`}
      onClick={() => {
        requestUsageFocus();
        if (!dock.open('system')) cancelUsageFocus();
      }}
    >
      {body}
    </button>
  );
}
