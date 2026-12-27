import { useEffect, useMemo, useRef, useState } from 'react';
import type { PanelProps } from './types';
import { shellNavigator } from '../store';
import type { TokenRange } from '@shared/usage-tokens';
import { analyticsQuery, connectedUsageQuery, readingsQuery, signInUsageQuery, dailyTotalsQuery, useAnalytics, useConnectedUsage, useDailyTotals, useReadings, useSignInUsage } from '../platform/hooks';
import { answeredGone, useQueryVisibility } from '../queries/shared';
import { clearSummary, useCombined } from '../platform/UsageImport';
import { UsageAnalytics } from '../platform/UsageAnalytics';
import { usageCards } from '../platform/usage-page-view';
import { UsageView } from '../platform/UsagePage';
import { aggregateHistory } from '../platform/usage-analysis';
import { rangeOf } from '../platform/usage-activity-view';

const RANGE_KEY = 'aos.usage.activity-range';

/** How often the times on the page ("read 2m ago", the countdowns) move while it is shown. */
const TICK_MS = 30_000;
/** A refresh that has not come back by then stops saying "Reading…" (the report keeps its last answer and its error). */
const REFRESH_WAIT_MS = 15_000;

/** One tracker per panel. Date, project and drill choices never enter the workspace or dispatch state. */
export default function UsagePanel({ visible: shown }: PanelProps) {
  return <UsageSurface shown={shown} />;
}

export function HomeUsage() {
  return <UsageSurface shown home />;
}

function UsageSurface({ shown, home = false }: { shown: boolean; home?: boolean }) {
  const [expanded, expand] = useState(!home);
  const visible = useQueryVisibility(shown);
  const scroller = useRef<HTMLDivElement>(null);
  const analytics = useAnalytics(visible);
  const readings = useReadings(visible && expanded);
  const connected = useConnectedUsage(visible);
  const history = readings.data;
  const { data: signIn } = useSignInUsage(visible && expanded);
  const [now, setNow] = useState(() => Date.now());
  const [refreshing, setRefreshing] = useState<number>();

  useEffect(() => {
    if (!visible) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(t);
  }, [visible]);

  // the refresh is over when the connected report answers again (or fails), or after the wait
  useEffect(() => {
    if (!visible || refreshing === undefined) return;
    if ((connected.at ?? 0) > refreshing) return setRefreshing(undefined);
    const t = window.setTimeout(() => setRefreshing(undefined), REFRESH_WAIT_MS);
    return () => window.clearTimeout(t);
  }, [refreshing, connected.at, connected.error, visible]);

  // the Activity section's range, remembered in this browser only (a per-viewer convenience; it may be unavailable)
  const [range, setRange] = useState<TokenRange>(() => { try { return rangeOf(Number(localStorage.getItem(RANGE_KEY))); } catch { return 30; } });
  const pick = (r: TokenRange) => { setRange(r); try { localStorage.setItem(RANGE_KEY, String(r)); } catch { /* kept for this view only */ } };
  const fallback = !home && !!analytics.error && !analytics.data;
  const daily = useDailyTotals(visible && fallback);
  const data = useMemo(() => analytics.data ?? (fallback && daily.data ? aggregateHistory(daily.data) : undefined), [analytics.data, fallback, daily.data]);

  const pool = useCombined(analytics.data);
  useEffect(() => { if (analytics.error && !analytics.data) clearSummary(); }, [analytics.error, analytics.data]);
  const refresh = () => {
    setRefreshing(Date.now());
    setNow(Date.now());
    for (const q of expanded ? [connectedUsageQuery, readingsQuery, signInUsageQuery, analyticsQuery] : [connectedUsageQuery, analyticsQuery]) q.refresh();
    if (fallback) dailyTotalsQuery.refresh();
  };

  // A paired device may not read this report. Home then has no Usage block, rather than an alert it can never clear.
  // Nor is there one while nothing has been counted, so a new PC's Home isn't a block of dashes. A failed read still says so.
  if (home && (answeredGone(analytics) || (!analytics.error && !pool?.data.facts.length))) return null;

  const details = <UsageView embedded={!!data} report={connected.data} error={connected.error} at={connected.at} history={history} signIn={signIn} now={now}
    refreshing={refreshing !== undefined} onRefresh={refresh} onSettings={() => shellNavigator()?.openSettings('usage')} />;
  return (
    <div className={home ? 'uv-home up-panel' : 'sw-fill up-panel'}>
      <div ref={scroller} className={home ? 'uv-home-body' : 'tl-scroll up-scroll'} tabIndex={0} aria-label="Usage by AI tool">
        {analytics.error && <p className="up-banner" role="alert">Couldn't read usage. {analytics.error} {fallback ? data ? 'Showing daily totals only, without projects or agents.' : daily.error ?? 'Reading daily totals…' : data ? 'Showing the last figures that were read.' : ''}</p>}
        {connected.error && analytics.data && <p className="up-banner" role="status">Couldn't read your account limits. {connected.error}</p>}
        {readings.error && <p className="up-banner" role="status">Couldn't read your account history. {readings.error}</p>}
        {data ? <UsageAnalytics key={fallback ? 'daily' : 'owner'} data={pool?.data ?? data} direct={analytics.data} lastCheck={fallback ? daily.at : analytics.at} compact={!expanded} toggle={home ? () => expand(!expanded) : undefined} cards={usageCards(connected.data, history, signIn, now)}
          connected={connected.data} history={readings.data} details={details} now={now} range={range} onRange={pick}
          refreshing={refreshing !== undefined} refresh={refresh} onNavigate={() => home ? scroller.current?.scrollIntoView({ block: 'nearest' }) : scroller.current?.scrollTo(0, 0)} />
          : fallback ? details : home && analytics.error ? null : <p role="status" className="up-empty">Reading usage…</p>}
      </div>
    </div>
  );
}
