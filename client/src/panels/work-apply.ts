import type { ManifestEntry, TeamSnapshot } from '@shared/teams';
import type { IntegrateInput } from '../teams/teams-api';
import { decisionsFor, type Picks } from './changes-work';

/** The existing integration step's one call (teams-api.ts teamsApi.integrate): POST /api/teams/:id/tasks/:task/integrate,
 * with the page's approval token, as the Changes inspector sends it. Passed in so a test can watch every request. */
export type Integrate = (teamId: string, taskId: string, input: IntegrateInput) => Promise<TeamSnapshot>;

/**
 * Integrate exactly the ticked changes (2026-12-01, slice 4; docs/UI-STANDARD.md, "The work view and changes"), by the
 * Changes inspector's own two steps and nothing else: first its decision call for the files whose tick differs from the
 * manifest's decision (changes-work.ts decisionsFor; skipped when none does), then its Integrate call. Both carry the
 * manifest's id (`expect`), so a worktree rescanned since the rows were drawn is refused by the service ("Review the changes
 * again; nothing was changed") exactly as in the inspector; the service also refuses when nothing is included. A failed
 * decision call stops before Integrate. Returns the team as the service answers it, for adopt().
 */
export async function integrateTicked(integrate: Integrate, o: { teamId: string; taskId: string; manifestId: string; entries: readonly ManifestEntry[]; picks: Picks }): Promise<TeamSnapshot> {
  const decide = decisionsFor(o.entries, o.picks);
  if (Object.keys(decide).length) await integrate(o.teamId, o.taskId, { decide, expect: o.manifestId });
  return integrate(o.teamId, o.taskId, { integrate: true, expect: o.manifestId });
}
