import type { Overview, OverviewProject } from '../../shared/types.js';
import { nowIso } from '../lib/ids.js';

/**
 * The Home screen's projects (the owner, 2026-11-07). A project is touched by its last agent session, its last Git commit or its last change to its vault note, the
 * three readings the Projects landing already makes (projects/service.ts readOverview); the newest of them is when it
 * was touched. Only projects touched within ACTIVE_DAYS are listed, the most recently touched first. Reading this
 * sends, starts and changes nothing.
 */
export const ACTIVE_DAYS = 30;
export const ACTIVE_WINDOW_MS = ACTIVE_DAYS * 86_400_000;

export type TouchedVia = 'session' | 'commit' | 'note';

export interface HomeProject {
  id: string;
  name: string;
  kind: string;
  description: string;
  touchedAt: string;
  /** Which reading was the newest. */
  via: TouchedVia;
  working: number;
  idle: number;
  lastCommit?: { at: string; subject: string };
  /** Git could not be asked about this folder (not a repository it can read, or no answer in time). */
  evidence?: string;
}

export interface HomeProjects {
  checkedAt: string;
  days: number;
  projects: HomeProject[];
  /** Registered, not archived, and not touched within the window: said as a number, never listed. */
  quiet: number;
}

/** The newest of a project's three readings, and which one it was. */
export function touched(e: Pick<OverviewProject, 'lastActivityAt' | 'lastCommit' | 'lastNoteAt'>): { at: string; via: TouchedVia } | undefined {
  const readings: Array<{ at: string | undefined; via: TouchedVia }> = [
    { at: e.lastActivityAt, via: 'session' },
    { at: e.lastCommit?.at, via: 'commit' },
    { at: e.lastNoteAt, via: 'note' },
  ];
  let best: { at: string; via: TouchedVia } | undefined;
  for (const r of readings) if (r.at && (!best || r.at > best.at)) best = { at: r.at, via: r.via };
  return best;
}

/** The projects touched within `days` of `nowMs`, newest first; the others are counted as quiet. */
export function homeProjects(overview: Pick<Overview, 'projects'>, nowMs = Date.now(), days = ACTIVE_DAYS): HomeProjects {
  const since = nowMs - days * 86_400_000;
  const projects: HomeProject[] = [];
  let quiet = 0;
  for (const e of overview.projects) {
    if (e.project.archived) continue;
    const t = touched(e);
    // "nothing that hasn't been touched in 30 days or more": a touch exactly 30 days ago is out
    if (!t || Date.parse(t.at) <= since) {
      quiet++;
      continue;
    }
    projects.push({
      id: e.project.id,
      name: e.project.name,
      kind: e.project.kind,
      description: e.project.description,
      touchedAt: t.at,
      via: t.via,
      working: e.agents.working,
      idle: e.agents.idle,
      ...(e.lastCommit ? { lastCommit: e.lastCommit } : {}),
      ...(e.evidenceUnavailable || e.evidenceUnchecked ? { evidence: e.evidenceUnavailable ?? e.evidenceUnchecked } : {}),
    });
  }
  projects.sort((a, b) => b.touchedAt.localeCompare(a.touchedAt) || a.name.localeCompare(b.name));
  return { checkedAt: nowIso(), days, projects, quiet };
}
