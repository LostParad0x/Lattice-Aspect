import type { ConnectedUsageReport, CrewUsageReport } from '@shared/platform';
import type { UsageAnalytics } from '@shared/usage-analytics';
import type { UsageHistoryReport } from '@shared/usage-pace';
import type { StoredSignInReport } from '@shared/usage-signin';
import { sharedQuery, useShared } from '../queries/shared';
import { ApiError } from '../api';
import { platformApi } from './api';

/**
 * The crew's usage report, read once a minute however many readers there are (the status bar's readout and any System
 * panel): one request a minute while the window is shown. A failed read keeps the last report and carries the error,
 * so a reader shows both and never a zero.
 */
export const USAGE_POLL_MS = 60_000;
export const crewUsageQuery = sharedQuery<CrewUsageReport>(() => platformApi.usage(), () => USAGE_POLL_MS);

export function useCrewUsage(visible = true) {
  return useShared(crewUsageQuery, visible);
}

/** The same readings by connected agent, for the navigation's Pinned section. */
export const connectedUsageQuery = sharedQuery<ConnectedUsageReport>(() => platformApi.connectedUsage(), () => USAGE_POLL_MS);

export function useConnectedUsage(visible = true) {
  return useShared(connectedUsageQuery, visible);
}

/** Each window's pace and how to switch on a reading that is off (upgrade plan 3.5), once a minute like the rows. */
export const usageHistoryQuery = sharedQuery<UsageHistoryReport>(() => platformApi.usageHistory(0), () => USAGE_POLL_MS);

export function useUsageHistory(visible = true) {
  return useShared(usageHistoryQuery, visible);
}

/** Home and visible Usage panels share the same owner-only analytics subscription. */
export const analyticsQuery = sharedQuery<UsageAnalytics>((): Promise<UsageAnalytics> => platformApi.usageAnalytics(analyticsQuery.get().data), () => USAGE_POLL_MS, {
  // A temporary network error may keep the previous report. Losing owner access must discard it.
  gone: e => e instanceof ApiError && (e.status === 401 || e.status === 403),
});
export const readingsQuery = sharedQuery(() => platformApi.usageHistory(60), () => USAGE_POLL_MS);
export const useAnalytics = (visible: boolean) => useShared(analyticsQuery, visible);
export const useReadings = (visible: boolean) => useShared(readingsQuery, visible);

/** Older and paired listeners can still supply anonymous daily totals to the same tracker. */
export const dailyTotalsQuery = sharedQuery(() => platformApi.usageTokens(90), () => USAGE_POLL_MS);
export const useDailyTotals = (visible: boolean) => useShared(dailyTotalsQuery, visible);

/**
 * Live usage through each tool's own sign-in: which switches are on and how each last ask went, once a minute; every five
 * seconds while a reading that is on waits for its first ask (the service asks one provider each 15 seconds), for two
 * minutes at most. A new reading or a failed ask has the usage lists read again at once instead of at their next minute
 * (2026-11-10: a reading switched on reached the navigation up to a minute after it was taken, and the figures from before
 * the switch stayed on screen in the meantime).
 */
export const SIGNIN_WAIT_POLL_MS = 5_000;
export const SIGNIN_WAIT_MAX_MS = 2 * 60_000;

export const signInWaiting = (report: StoredSignInReport | undefined): boolean => !!report?.providers.some((p) => p.on && p.state === 'waiting');

export function signInPollMs(report: StoredSignInReport | undefined, waitedMs = 0): number {
  return signInWaiting(report) && waitedMs < SIGNIN_WAIT_MAX_MS ? SIGNIN_WAIT_POLL_MS : USAGE_POLL_MS;
}

/** What of the report the usage rows are built from: each provider's newest reading, and whether its last ask failed or
 * was skipped (nothing to read and no fault: not signed in to the tool, a company sign-in, no subscription). */
export const signInStamp = (report: StoredSignInReport): string => report.providers.map((p) => `${p.provider}:${p.lastReadingAt ?? ''}:${p.state === 'failed' || p.state === 'skipped' ? p.state : ''}`).join(',');

/**
 * The state the switches' poll keeps between its reads: the stamp of the last report, which tells when a reading or a
 * failure arrived (refresh then reads the usage lists again), and when the present wait for a first ask began, which
 * caps the quicker reads. After a gap longer than that cap (no reader was on screen, so nothing was read) a wait counts
 * as a new one, so one begun after the readers came back gets its quicker reads too.
 */
export function signInFollower(refresh: () => void, now: () => number = Date.now) {
  let seen: string | undefined, waitSince: number | undefined, lastAt: number | undefined;
  return {
    take(report: StoredSignInReport): void {
      const t = now(), stamp = signInStamp(report);
      if (seen !== undefined && stamp !== seen) refresh();
      seen = stamp;
      if (!signInWaiting(report)) waitSince = undefined;
      else if (waitSince === undefined || (lastAt !== undefined && t - lastAt > SIGNIN_WAIT_MAX_MS)) waitSince = t;
      lastAt = t;
    },
    pollMs(report: StoredSignInReport | undefined): number {
      return signInPollMs(report, waitSince === undefined ? 0 : now() - waitSince);
    },
  };
}

const signInFollow = signInFollower(() => { for (const q of [connectedUsageQuery, crewUsageQuery, usageHistoryQuery]) q.refresh(); });
export const signInUsageQuery = sharedQuery<StoredSignInReport>(async () => {
  const report = await platformApi.signIn();
  signInFollow.take(report);
  return report;
}, (last) => signInFollow.pollMs(last));

export function useSignInUsage(visible = true) {
  return useShared(signInUsageQuery, visible);
}

/**
 * The status bar asks the System panel to bring Usage and limits into view. The panel may not exist yet (it is opened
 * by the same click and loads on first show), so the request waits a few seconds for a panel to take it.
 */
const FOCUS_WAIT_MS = 5000;
let focusAskedAt = 0;
const focusListeners = new Set<() => void>();

export function requestUsageFocus(): void {
  focusAskedAt = Date.now();
  for (const l of focusListeners) l();
}

export function cancelUsageFocus(): void {
  focusAskedAt = 0;
}

/** Called now if a request is waiting, and again for each new one. */
export function onUsageFocus(l: () => void): () => void {
  focusListeners.add(l);
  if (focusAskedAt && Date.now() - focusAskedAt < FOCUS_WAIT_MS) l();
  return () => void focusListeners.delete(l);
}

/** True once per request: the first panel to take it scrolls. */
export function takeUsageFocus(): boolean {
  const asked = focusAskedAt && Date.now() - focusAskedAt < FOCUS_WAIT_MS;
  focusAskedAt = 0;
  return !!asked;
}
