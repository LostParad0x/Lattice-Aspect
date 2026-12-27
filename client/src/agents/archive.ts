import { approvalToken, request } from '../api';
import type { Backend } from '@shared/unified';
import type { DeletedTeam, TeamSummary } from '@shared/teams';
import { managedApi } from './managed-api';
import { agentsQuery, sharedQuery } from '../queries/shared';
import { managedStatusQuery } from '../workspaces/ideQueries';
import { teamsApi } from '../teams/teams-api';
import { dock } from '../workspaces/dock';
import { useApp } from '../store';

/**
 * Archiving managed agents, in one place (2026-11-03, daily-use audit): one agent, every finished agent at once, and the
 * restore list. Archiving never deletes: the conversation, its native history and its files stay, and Restore brings it
 * back to the agent lists. Each change holds the page key and the approval token, like every other change.
 * The navigation's and the strip's "Archive agent…" (workspaces/NavRail.tsx `agentMenu`) use archiveAgent.
 */

/** Finished agents are those untouched for more than this many days (agent experiment, 2026-11-03: a week). */
export const FINISHED_DAYS = 7;

export const KEPT = 'Its conversation history with the provider and its files are kept: nothing is deleted. Restore it any time from Archived agents.';

export interface ArchivedAgent { id: string; key: string; title: string; provider: Backend; archivedAt: string; updatedAt: string }
export interface FinishedAgent { id: string; title: string; provider: Backend; updatedAt: string }
export interface AgentArchive { archived: string[]; kept: Array<{ who: string; reason: string }> }

let token: string | undefined;
async function change<T>(url: string, data: unknown = {}): Promise<T> {
  if (!token) token = await approvalToken();
  // A failed change is never replayed; a new token only applies to the next deliberate action.
  try { return await request<T>('POST', url, data, { 'x-agentic-os-approval': token }); }
  catch (error) { token = undefined; throw error; }
}

export const archiveApi = {
  archived: () => request<{ sessions: ArchivedAgent[] }>('GET', '/api/managed/archived'),
  restore: (id: string) => change<unknown>(`/api/managed/sessions/${encodeURIComponent(id)}/restore`),
  finished: (days = FINISHED_DAYS) => request<{ days: number; sessions: FinishedAgent[] }>('GET', `/api/managed/finished?days=${days}`),
  archiveFinished: (days: number, ids: string[]) => change<{ archived: string[]; skipped: Array<{ id: string; title: string; reason: string }> }>('/api/managed/finished/archive', { days, ids }),
  /** A team's Archive and Delete with the "also archive its agents" box. */
  archiveTeam: (id: string, archiveAgents: boolean) => change<{ teams: TeamSummary[]; agents?: AgentArchive }>(`/api/teams/${encodeURIComponent(id)}/archive`, { archiveAgents }),
  deleteTeam: (id: string, input: { key: string; name: string; digest: string; archiveAgents: boolean }) => change<{ deleted: DeletedTeam; agents?: AgentArchive; teams: TeamSummary[] }>(`/api/teams/${encodeURIComponent(id)}/delete`, input),
};

/**
 * The finished managed agents, read for the Needs-you row "N finished managed agents" (wave 5, daily-use audit F6). Read
 * once a minute: the list moves only when a week passes or something is archived, and an archive refreshes it at once.
 */
export const finishedQuery = sharedQuery<{ days: number; sessions: FinishedAgent[] }>(() => archiveApi.finished(), () => 60_000);

/** The Needs-you row's words for the finished agents, or nothing when there are none. */
export function finishedNeedText(n: number, days = FINISHED_DAYS): { text: string; meta: string } | undefined {
  if (!n) return undefined;
  return { text: `${n} finished managed agent${n === 1 ? '' : 's'}`, meta: `agents · unused for more than ${days} days · archiving keeps every conversation` };
}

/** Every list that shows managed agents reads again: the agent lists, the shell's managed status and the finished list. */
export function refreshAgentLists(): void {
  agentsQuery.refresh();
  managedStatusQuery.refresh();
  finishedQuery.refresh();
}

/** What archiving a team's agents did, as one sentence for a toast. */
export function agentArchiveText(a: AgentArchive | undefined): string {
  if (!a) return '';
  const kept = a.kept.length ? ` Kept ${a.kept.map((k) => `${k.who} (${k.reason})`).join(', ')}.` : '';
  return ` ${a.archived.length} of its agents ${a.archived.length === 1 ? 'was' : 'were'} archived too.${kept}`;
}

/**
 * Archive one managed agent, after a confirm. An agent that is a teammate leaves through its team instead, so a team
 * never points at an archived record: the team opens with a note.
 */
export async function archiveAgent(s: { id: string; title: string }, doc?: Document): Promise<boolean> {
  const app = useApp.getState();
  const member = await teamsApi.members().then((r) => r.members.find((m) => m.sessionId === s.id && !m.archived), () => undefined);
  if (member) {
    app.toast(`“${s.title}” is a teammate in ${member.team}. Remove it from the team in the Team panel first, or archive the team with its agents.`, 'warn');
    dock.open('team', { teamId: member.teamId });
    return false;
  }
  const answer = await app.ask({ title: `Archive “${s.title}”?`, message: `It leaves your agent lists. ${KEPT}`, confirmLabel: 'Archive agent', doc });
  if (!answer.ok) return false;
  try {
    await managedApi.action(s.id, 'archive');
    refreshAgentLists();
    app.toast(`“${s.title}” was archived.`, 'ok');
    return true;
  } catch (e) {
    app.toast(`“${s.title}” was not archived: ${(e as Error).message}`, 'warn');
    return false;
  }
}

/**
 * Archive every finished agent in one action: the list is read first and shown as a count in the confirm, and only
 * those still finished when the change arrives are archived (any that changed are named, not archived).
 */
export async function archiveFinishedAgents(days = FINISHED_DAYS, doc?: Document): Promise<number> {
  const app = useApp.getState();
  let found: FinishedAgent[];
  try { found = (await archiveApi.finished(days)).sessions; } catch (e) { app.toast(`Could not list finished agents: ${(e as Error).message}`, 'warn'); return 0; }
  if (!found.length) { app.toast(`No finished agents: none has gone unused for more than ${days} days with nothing waiting.`, 'ok'); return 0; }
  const n = found.length, names = found.slice(0, 6).map((s) => `“${s.title}”`).join(', ') + (n > 6 ? ` and ${n - 6} more` : '');
  const answer = await app.ask({
    title: `Archive ${n} finished agent${n === 1 ? '' : 's'}?`,
    message: `${n === 1 ? 'This agent has' : `These ${n} agents have`} not been used for more than ${days} days, ${n === 1 ? 'is' : 'are'} not in a turn, ${n === 1 ? 'has' : 'have'} nothing queued and ${n === 1 ? 'is' : 'are'} in no active team: ${names}. Archiving is not deleting: every conversation, its provider history and its files are kept, and each one can be restored from Archived agents.`,
    confirmLabel: `Archive ${n} agent${n === 1 ? '' : 's'}`,
    doc,
  });
  if (!answer.ok) return 0;
  try {
    const out = await archiveApi.archiveFinished(days, found.map((s) => s.id));
    refreshAgentLists();
    const skipped = out.skipped.length ? ` ${out.skipped.length} kept: ${out.skipped.map((s) => `“${s.title}” ${s.reason}`).join('; ')}.` : '';
    app.toast(`Archived ${out.archived.length} agent${out.archived.length === 1 ? '' : 's'}. Restore any from Archived agents.${skipped}`, out.skipped.length ? 'warn' : 'ok');
    return out.archived.length;
  } catch (e) {
    app.toast(`Nothing was archived: ${(e as Error).message}`, 'warn');
    return 0;
  }
}

/** Bring an archived agent back to the agent lists, as it was. Nothing is started or sent. */
export async function restoreAgent(s: { id: string; title: string }): Promise<boolean> {
  const app = useApp.getState();
  try {
    await archiveApi.restore(s.id);
    refreshAgentLists();
    app.toast(`“${s.title}” is back in your agent lists. Nothing was started or sent.`, 'ok');
    return true;
  } catch (e) {
    app.toast(`“${s.title}” was not restored: ${(e as Error).message}`, 'warn');
    return false;
  }
}
