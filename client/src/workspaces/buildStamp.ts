import { useEffect, useState } from 'react';
import { emptyHealthCounts, worstHealth, type HealthReport, type HealthRow } from '@shared/health';
import { shortId, type LoadedIdentity } from '@shared/build-identity';
import { useHealth } from './ideQueries';

/**
 * The page's own build (Issues and Releases A2, shared/build-identity.ts). release.mjs fixes a stamp before it compiles
 * and Vite compiles it into this bundle (__AOS_BUILD_STAMP__, client/vite.config.ts); the service reports the stamp of
 * the build it loaded at its start. When the two differ the page is not the build the service runs (a window or tab
 * kept open across an install, or a service left running after dist was replaced), which one healthy answer from the
 * service never shows. The comparison is a row in System's Health list, computed here (the service cannot know which
 * page asks), and a plain notice in the status bar while they differ. The desktop shell reports its own stamp, which
 * differs by design when only the page and the service were installed; it is said, never warned about.
 */
declare const __AOS_BUILD_STAMP__: string | undefined;
const HEX64 = /^[0-9a-f]{64}$/;
/** The stamp compiled into this page, or undefined in a page that was not built by release.mjs (the dev server, tests). */
export const PAGE_STAMP: string | undefined = typeof __AOS_BUILD_STAMP__ === 'string' && HEX64.test(__AOS_BUILD_STAMP__) ? __AOS_BUILD_STAMP__ : undefined;
/** The row's check id: the page's own, never one the service runs (so it has no "Run again"). */
export const PAGE_BUILD_CHECK = 'page-build';

export type PageBuildState = 'same' | 'stale' | 'unknown';
export interface PageBuildCheck { state: PageBuildState; row: HealthRow }

/**
 * This page's stamp against the build the service reports. same: the page is the service's build. stale: both are known
 * and differ. unknown: either side has no stamp (the dev server, a service from before identity reporting, one with no
 * manifest), so nothing is claimed. shellStamp: what the desktop shell says it was built with, when it says.
 */
export function pageBuildCheck(pageStamp: string | undefined, service: Pick<LoadedIdentity, 'known' | 'stamp' | 'buildId' | 'reason'> | undefined, at: string, shellStamp?: string, newInstall = false): PageBuildCheck {
  const shell = shellStamp ? ` The desktop shell was built as ${shortId(shellStamp)}. It is installed on its own (install --shell), so it may differ.` : '';
  const row = (state: HealthRow['state'], sentence: string, fix?: string): HealthRow => ({ id: PAGE_BUILD_CHECK, check: PAGE_BUILD_CHECK, title: 'This page', state, sentence: `${sentence}${shell}`, ...(fix ? { fix } : {}), ranAt: at });
  // a copy built with npm run build or by a copy's installer stamps neither side: there is nothing to compare, and nothing
  // is wrong (2026-11-26: a tester's first look at Health read "Not known" as a fault)
  if (newInstall && !pageStamp && service && !service.known && service.reason === 'missing') return { state: 'unknown', row: row('ok', 'Neither this page nor the service carries a build stamp (this copy was built without the release tool), so the two are not compared. Nothing needs doing.') };
  if (!pageStamp) return { state: 'unknown', row: row('unknown', 'This page carries no build stamp (it was not built by release.mjs, as on the dev server), so whether it is the build the service runs is not known.') };
  if (!service?.known || !service.stamp) return { state: 'unknown', row: row('unknown', `This page is build stamp ${shortId(pageStamp)}. The service reports no build of its own (${service ? service.reason ?? 'not known' : 'not read yet'}), so the two are not compared.`) };
  if (service.stamp === pageStamp) return { state: 'same', row: row('ok', `This page is the build the service runs (${shortId(service.buildId)}).`) };
  return { state: 'stale', row: row('warning', `This page is from another build (stamp ${shortId(pageStamp)}) than the one the service runs (${shortId(service.buildId)}, stamp ${shortId(service.stamp)}): it was loaded before the service changed build.`, 'Reload the window (Ctrl+R) to load the page of the build the service runs.') };
}

/** The Health report with the page's row added, its counts and state worked out again. */
export function withPageRow(report: HealthReport | undefined, row: HealthRow | undefined): HealthReport | undefined {
  if (!report || !row || !report.rows.length) return report;
  const rows = [...report.rows.filter((r) => r.id !== row.id), row];
  const counts = emptyHealthCounts();
  for (const r of rows) counts[r.state]++;
  const order = ['failing', 'warning', 'unknown', 'ok'];
  return { ...report, rows: rows.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state)), counts, state: worstHealth(rows) };
}

/**
 * This page's build against the service's: from the stamp compiled into the page and the build the service's health
 * answer reports (already read every 20 s for the status bar). Undefined until the service has answered.
 */
export function usePageBuild(visible = true): PageBuildCheck | undefined {
  const { data } = useHealth(visible);
  const shell = useShellStamp();
  return data ? pageBuildCheck(PAGE_STAMP, data.build, data.time ?? new Date().toISOString(), shell, data.newInstall === true) : undefined;
}

/** The stamp the desktop shell says it was built with: undefined outside the desktop app, or in a shell from before it said. */
export function useShellStamp(): string | undefined {
  const [stamp, setStamp] = useState<string>();
  useEffect(() => {
    const ask = typeof window !== 'undefined' ? window.aosDesktop?.shell?.build : undefined;
    if (!ask) return;
    let live = true;
    void ask().then((b) => { if (live && b && typeof b.stamp === 'string' && HEX64.test(b.stamp)) setStamp(b.stamp); }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  return stamp;
}
