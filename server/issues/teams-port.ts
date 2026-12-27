import type { TeamService } from '../orchestration/teams.js';
import type { IntegrationRecord, TaskKind, TeamTask } from '../../shared/teams.js';
import type { TaskIssueRef } from '../../shared/issues.js';

/**
 * What the issues service asks of Team Workspaces (2026-11-19; assignment section 5). TeamTask stays the execution system:
 * this reads tasks, creates one through the team service's own idempotent createTask (by key) and writes the additive
 * reciprocal reference on the task. Nothing here starts an agent, assigns a turn or changes how dependencies complete.
 */
export interface IssueTaskSummary {
  teamId: string; teamName: string; teamArchived: boolean; taskId: string; number: number; title: string; status: TeamTask['status']; kind: TaskKind;
  owner?: string; integrations: IntegrationRecord[]; issues: TaskIssueRef[];
}
export interface IssueTeamInfo { id: string; name: string; projectId?: string; archived: boolean; running: boolean }
export interface IssueTeamsPort {
  teams(): IssueTeamInfo[];
  team(teamId: string): IssueTeamInfo | undefined;
  task(teamId: string, taskId: string): IssueTaskSummary | undefined;
  /** The task created under this idempotency key, if it exists (the outbox's recovery). */
  taskByKey(teamId: string, key: string): IssueTaskSummary | undefined;
  createTask(teamId: string, input: { key: string; title: string; detail: string; acceptance: string[]; kind: TaskKind; paused: boolean }): IssueTaskSummary;
  linkIssue(teamId: string, taskId: string, ref: TaskIssueRef, remove?: boolean): void;
}

export function teamsPort(teams: () => TeamService | undefined): IssueTeamsPort {
  const t = () => { const s = teams(); if (!s) throw Object.assign(new Error('Team Workspaces are not available.'), { code: 'UNAVAILABLE' }); return s; };
  return {
    teams: () => t().issueTeams(),
    team: (teamId) => t().issueTeams().find((x) => x.id === teamId),
    task: (teamId, taskId) => t().issueTask(teamId, taskId),
    taskByKey: (teamId, key) => t().issueTaskByKey(teamId, key),
    createTask: (teamId, input) => { const task = t().createTask(teamId, input); return t().issueTask(teamId, task.id)!; },
    linkIssue: (teamId, taskId, ref, remove) => t().linkIssue(teamId, taskId, ref, remove),
  };
}
