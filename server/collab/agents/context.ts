import { createHash } from 'node:crypto';
import { AGENT_LIMITS, type ProjectTool, type RunContext, type WorkCategory } from '../../../shared/collab/agents.js';
import { PROJECT_SCOPE, type SharedProjectId } from '../../../shared/collab/ids.js';
import type { RoomRows } from '../store/room-rows.js';
import type { RunRecord, TermsRecord } from './model.js';

/**
 * What a shared run's runtime is handed (package 5A; BRIEF 9.1): a new conversation per run and attempt, built only from
 * the shared brief, the permitted history and the task, the source checkpoint and the policy. It never names, resumes or
 * warms a private session; it carries no credential (each person's provider sign-ins stay on their device and the
 * runtime there uses them); and its tools are typed project actions filtered to the kind of work, never the local MCP
 * gateway, the page key or the app's routes. The owner's own agent keeps its owner's vault scope (the owner, 2026-11-22):
 * what it draws from there enters the project only in what it deliberately contributes.
 *
 * Permitted history is what the executing device holds of the room that the run's scope admits: the message that asked
 * for the work, when it is in the run's scope or the whole project, so nobody's restricted conversation reaches a run in
 * another scope.
 */

/**
 * The typed project actions a run may call, by kind of work. Reading is always allowed; changing needs the kind of work.
 * Package 5B implemented them (act.ts) and kept only the ones a package on the work branch backs: a review answers in the
 * conversation, an edit is proposed as a suggestion, research and planning contribute knowledge and tasks. Package W1 added
 * source proposals and artifacts: reading them is always allowed; a review and an edit or test may comment on a proposal's
 * line; an edit or test may propose from the run's own branch; artifact work adds a version. Nothing integrates, rejects or
 * deletes. Drafts, publishing and deploying still have no action, so those kinds of work reply only.
 */
const READ_TOOLS: ProjectTool[] = [
  'project.read.brief', 'project.read.task', 'project.read.documents', 'project.read.conversation', 'project.knowledge.search',
  'project.source.proposals', 'project.source.diff', 'project.artifacts.read',
];
const TOOLS: Record<WorkCategory, ProjectTool[]> = {
  discussion: ['project.reply'],
  research: ['project.reply', 'project.knowledge.contribute'],
  planning: ['project.reply', 'project.task.propose'],
  review: ['project.reply', 'project.source.comment'],
  editing: ['project.reply', 'project.document.suggest', 'project.source.comment', 'project.source.propose'],
  testing: ['project.reply', 'project.source.comment', 'project.source.propose'],
  artifact: ['project.reply', 'project.artifact.add'],
  publish: ['project.reply'],
  deploy: ['project.reply'],
};

export function sharedProjectTools(category: WorkCategory, discussionOnly: boolean): ProjectTool[] {
  return discussionOnly ? [...READ_TOOLS, 'project.reply'] : [...READ_TOOLS, ...TOOLS[category]];
}

const json = (text: string): Record<string, unknown> | null => { try { const v = JSON.parse(text) as unknown; return v && typeof v === 'object' ? v as Record<string, unknown> : null; } catch { return null; } };
const cut = (s: unknown, n: number): string => (typeof s === 'string' ? s.slice(0, n) : '');

export function buildRunContext(input: { projectId: SharedProjectId; run: RunRecord; terms: TermsRecord | null; room: RoomRows | null }): RunContext {
  const { projectId, run, terms, room } = input;
  const admits = (scope: string) => scope === run.scopeId || scope === PROJECT_SCOPE;
  let task: RunContext['task'] = null;
  if (run.taskId && room) {
    const row = room.get('task', run.taskId), body = row ? json(row.body) : null;
    if (row && body && admits(row.scope)) {
      task = { taskId: run.taskId, title: cut(body.title, 300), body: cut(body.body, 8000), criteria: Array.isArray(body.criteria) ? body.criteria.slice(0, 32).map((c) => cut(c, 500)) : [], revision: typeof body.revision === 'number' ? body.revision : 0 };
    }
  }
  const history: RunContext['history'] = [];
  if (run.initiating.kind === 'message' && room) {
    const row = room.get('message', run.initiating.id), body = row ? json(row.body) : null;
    if (row && body && !row.deleted && admits(row.scope)) history.push({ messageId: row.id, author: row.author, body: cut(body.body, 8000) });
  }
  const context: Omit<RunContext, 'inputHash'> = {
    projectId: projectId as RunContext['projectId'], runId: run.runId, operationId: run.operationId, attempt: run.attempt,
    conversationKey: `shared-run:${projectId}:${run.runId}:${run.attempt}`, fresh: true,
    agent: run.agent, requester: run.requester, category: run.category, scopeId: run.scopeId, brief: run.brief, task, history, source: run.source,
    policy: {
      discussionOnly: run.discussionOnly, turns: run.budget.turns, hopsLeft: Math.max(0, Math.min(terms?.maxHops ?? 0, AGENT_LIMITS.hopsMax) - run.hop),
      grantId: run.grantId, output: run.output, maxTurns: terms?.maxTurns ?? run.budget.turns,
    },
    tools: sharedProjectTools(run.category, run.discussionOnly),
    vault: 'owner-only',
  };
  // the input's hash: every receipt of this run names it, so what the runtime was given can be checked later
  const inputHash = createHash('sha256').update(JSON.stringify(context)).digest('hex');
  return { ...context, inputHash };
}
