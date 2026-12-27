import { CERTAINTY_LABEL, FACT_PROVENANCE_LABEL, attemptKindOf, effectiveMembership, refusedRollback, type BuildRecord, type InstanceState, type ReleaseRecord, type RuntimeView } from '@shared/issues';

/**
 * The touch view's release status for one project (docs/issues/notes/E.md "Release status"): the latest builds and what each
 * holds as recorded (membership with its corrections, never worked out again here), and what each known instance last
 * reported, from the service's derived instance states (shared/issues.ts deriveInstances). Only a fresh, observed,
 * verified report says what runs now; anything else is "unknown now" with the last report dated, as issueLabels says it.
 */
export const RELEASE_VIEW_LIMITS = { builds: 5, holds: 12, releases: 5 } as const;

/** A time as the labels write it: 2026-11-19 14:02 UTC. */
export const when = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

export interface BuildRow {
  buildId: string; label: string; builtAt: string; provenance: string; source: string;
  holds: Array<{ key: string; certainty: string; firm: boolean }>; more: number;
}
export interface InstanceRow {
  instanceId: string; label: string;
  /** running: a fresh observed identity; unknown: stale, manual or unverified (dated); none: never reported. */
  state: 'running' | 'unknown' | 'none';
  headline: string; detail: string; install?: string;
}
export interface ReleaseRow { id: string; label: string; channel: string; state: string; builds: string }

export function buildName(builds: readonly Pick<BuildRecord, 'buildId' | 'label'>[], buildId: string | null | undefined, legacy?: boolean): string {
  if (buildId) return builds.find((b) => b.buildId === buildId)?.label ?? `an unrecorded build (${buildId.slice(0, 12)})`;
  return legacy ? 'a build from before exact identity' : 'no identity';
}

export function buildRows(builds: readonly BuildRecord[]): BuildRow[] {
  return builds.slice(0, RELEASE_VIEW_LIMITS.builds).map((b) => {
    const held = effectiveMembership(b).filter((m) => m.certainty !== 'excluded');
    return {
      buildId: b.buildId, label: b.label, builtAt: b.builtAt, provenance: FACT_PROVENANCE_LABEL[b.provenance],
      source: [b.source.commit ? b.source.commit.slice(0, 10) : 'no commit recorded', b.source.dirty ? 'with uncommitted changes' : ''].filter(Boolean).join(' '),
      // a correction that added an issue the build's own record did not name carries no key: said as such
      holds: held.slice(0, RELEASE_VIEW_LIMITS.holds).map((m) => ({ key: m.issueKey || 'An issue', certainty: `${CERTAINTY_LABEL[m.certainty]}${m.issueKey ? '' : ', added by a correction'}`, firm: m.certainty === 'confirmed' || m.certainty === 'manual' })),
      more: Math.max(0, held.length - RELEASE_VIEW_LIMITS.holds),
    };
  });
}

export function instanceRows(instances: readonly InstanceState[], builds: readonly BuildRecord[], now = Date.now(), receipts: RuntimeView['receipts'] = []): InstanceRow[] {
  return instances.map((i) => {
    const base = { instanceId: i.instanceId, label: i.label };
    const install = i.install ? installText(i.install, builds, receipts) : undefined;
    if (!i.last) return { ...base, state: 'none', headline: 'No report yet', detail: 'This instance has not reported what it runs.', ...(install ? { install } : {}) };
    const name = buildName(builds, i.last.buildId, i.last.legacy);
    if (i.current) return { ...base, state: 'running', headline: `Running ${buildName(builds, i.current.buildId)}`, detail: `Observed ${ago(i.last.at, now)} (${when(i.last.at)}).`, ...(install ? { install } : {}) };
    const why = i.freshness === 'stale' ? 'the report is older than 15 minutes' : i.last.provenance !== 'observed' ? `the report was ${FACT_PROVENANCE_LABEL[i.last.provenance].toLowerCase()}` : i.last.legacy ? 'its identity is unverified' : 'the report is not a verified identity';
    return { ...base, state: 'unknown', headline: 'Unknown now', detail: `Last reported ${name} at ${when(i.last.at)} (${ago(i.last.at, now)}); ${why}.`, ...(install ? { install } : {}) };
  });
}

function installText(install: NonNullable<InstanceState['install']>, builds: readonly BuildRecord[], receipts: RuntimeView['receipts'] = []): string {
  const name = buildName(builds, install.expectedBuildId);
  const last = install.stages.at(-1);
  const at = last ? ` (${when(last.at)})` : '';
  // a rollback or restore by hand names the build it put back (attemptKindOf): never "install of" that build
  const mine = receipts.filter((r) => r.attemptId === install.attemptId), kind = attemptKindOf(mine);
  if (refusedRollback(mine)) return `Rollback to ${name}: refused. Nothing changed${at}.`;
  if (kind === 'rollback') return install.outcome === 'failed' ? `Rollback to ${name}: failed${at}.` : `Rolled back by hand to ${name}. Not confirmed until it reports${at}.`;
  if (kind === 'restore') return `Restore of ${name}: delivered, not confirmed${at}.`;
  switch (install.outcome) {
    case 'confirmed': return `Install of ${name}: confirmed by its loaded identity${at}.`;
    case 'failed': return `Install of ${name}: failed${at}.`;
    case 'rolled-back': return `Install of ${name}: rolled back${at}.`;
    default: return `Install of ${name}: in progress, not confirmed${at}.`;
  }
}

export function releaseRows(releases: readonly ReleaseRecord[], builds: readonly BuildRecord[]): ReleaseRow[] {
  return releases.slice(0, RELEASE_VIEW_LIMITS.releases).map((r) => ({
    id: r.id, label: r.label, channel: r.channel, state: r.state === 'finalized' ? 'Finalized' : 'Draft',
    builds: r.buildIds.length ? r.buildIds.map((id) => buildName(builds, id)).join(', ') : 'no build chosen',
  }));
}

export function releaseStatus(input: { builds: readonly BuildRecord[]; runtime: RuntimeView; releases: readonly ReleaseRecord[] }, now = Date.now()) {
  // G1: the builds come a page at a time; a build outside the page is named from the runtime view's labels
  const named = [...input.builds, ...Object.entries(input.runtime.labels ?? {}).filter(([id]) => !input.builds.some((b) => b.buildId === id)).map(([buildId, label]) => ({ buildId, label }) as unknown as BuildRecord)];
  return { builds: buildRows(input.builds), instances: instanceRows(input.runtime.instances, named, now, input.runtime.receipts), releases: releaseRows(input.releases, named) };
}
