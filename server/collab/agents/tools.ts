import { createHash } from 'node:crypto';
import { z } from 'zod';
import { PROJECT_LOCAL_TOOLS, PROJECT_TOOLS, type ProjectTool } from '../../../shared/collab/agents.js';
import type { HostTool } from '../../agents/managed/host-tools.js';
import { BoundaryRefusal, resolveSource } from '../work/install.js';
import type { CoordinatorEngine } from './coordinator.js';
import { hostToolName, PROJECT_TOOL_WORDS, type AppSharedRunScheduler } from './scheduler.js';

/**
 * `sharedProjectTools` for `turnTools` (package 5B; ARCHITECTURE.md decision 5): the exclusive provider for a shared
 * run's conversation. Such a conversation gets the typed project actions its run was given, as `project_<name>` tools,
 * and nothing else of the app's beyond its owner's vault reading tools (app.ts adds those): never the Orchestrator's,
 * team, issue or network-request tools, never the MCP gateway, the page key or the app's routes.
 *
 * Each call goes to the engine as `agents.act`, which decides it there and then (act.ts): the run still running, the
 * action in its kind of work, the requester's access and scopes now. The schemas below describe the inputs to the runtime;
 * the engine checks them again. A change becomes the run's tool receipt.
 *
 * It reaches every runtime the app runs through the one path the app's own tools take (contract.ts hostTools, handed
 * natively to Claude, Codex and Local · Strata, through the tool bridge to Grok, Gemini, Cursor and Local · Hermes:
 * shared/runtime-contract.ts appToolsChannel).
 */

const docId = z.string().regex(/^doc_[0-9a-f]{32}$/).describe('A document id (doc_ and 32 hex), from project_read_documents.');
const recordId = z.string().max(200);
const conversationId = z.string().max(200).describe('A conversation id; "main" is the project\'s own conversation.');
export const PROJECT_TOOL_SCHEMAS: Record<ProjectTool, z.ZodObject> = {
  'project.read.brief': z.object({}),
  'project.read.task': z.object({ taskId: recordId.optional().describe('A task id; this run\'s task when left out, or the list of tasks when the run has none.') }),
  'project.read.documents': z.object({ docId: docId.optional() }),
  'project.read.conversation': z.object({ conversationId: conversationId.optional(), limit: z.number().int().min(1).max(50).optional() }),
  'project.knowledge.search': z.object({ query: z.string().min(1).max(500), limit: z.number().int().min(1).max(20).optional() }),
  'project.reply': z.object({ body: z.string().min(1).max(8000).describe('The message, plain text.'), conversationId: conversationId.optional(), parentId: recordId.optional().describe('A message id, to answer in its thread.') }),
  'project.task.propose': z.object({ title: z.string().min(1).max(300), body: z.string().max(8000).optional(), criteria: z.array(z.string().min(1).max(500)).max(32).optional() }),
  'project.document.suggest': z.object({ docId, from: z.number().int().min(0).describe('Start of the range, in UTF-16 code units from 0.'), to: z.number().int().min(0).describe('End of the range.'), replacement: z.string().max(65536), note: z.string().max(4000).optional() }),
  'project.knowledge.contribute': z.object({ title: z.string().min(1).max(300), text: z.string().min(1).max(16000).describe('Your own words; nothing links back to where they came from.'), tags: z.array(z.string().min(1).max(40)).max(8).optional() }),
  // package W1
  'project.source.proposals': z.object({ status: z.enum(['open', 'withdrawn', 'rejected', 'integrated']).optional() }),
  'project.source.diff': z.object({ proposalId: recordId.describe('A proposal id, from project_source_proposals.'), rev: z.number().int().min(1).optional().describe('A revision; the current one when left out.'), offset: z.number().int().min(0).optional().describe('Where to read on, as the previous page said.') }),
  'project.source.comment': z.object({
    proposalId: recordId, body: z.string().min(1).max(4000).describe('The comment, plain text.'),
    at: z.object({ rev: z.number().int().min(1), anchor: z.object({ path: z.string().min(1).max(1024), line: z.number().int().min(1), side: z.enum(['old', 'new']) }) }).optional().describe('Start a thread at a line of a revision.'),
    replyTo: z.string().max(40).optional().describe('A thread id (th_ and 32 hex), to answer it instead.'),
  }),
  'project.source.propose': z.object({ title: z.string().min(1).max(300), body: z.string().max(8000).optional(), branch: z.string().min(1).max(200).optional().describe('A branch in this run\'s folder; the checked-out branch when left out.') }),
  'project.artifacts.read': z.object({ artifactId: recordId.optional().describe('An artifact id; the list of artifacts when left out.') }),
  'project.artifact.add': z.object({ artifactId: recordId, path: z.string().min(1).max(1024).describe('The file in this run\'s folder, as a project-relative path with forward slashes.'), note: z.string().max(2000).optional() }),
};

/**
 * Package W1: this device's own folder for a shared run's conversation, for the actions that use one (the run's folder,
 * inside the shared project's attached folder; null when there is none). attach.ts gives it from the app's records.
 */
export interface SharedRunFolders {
  folderOf(sessionId: string, projectId: string): string | null;
}

/** What the service names on this device for an action that touches the run's folder; the runtime's input never names it. */
async function localFor(tool: ProjectTool, args: Record<string, unknown>, sessionId: string, projectId: string, folders: SharedRunFolders | undefined): Promise<{ root?: string; file?: string } | undefined> {
  if (!PROJECT_LOCAL_TOOLS.has(tool)) return undefined;
  const folder = folders?.folderOf(sessionId, projectId) ?? null;
  if (!folder) throw new Error('This run has no folder of its own inside the shared project\'s folder on this PC.');
  if (tool === 'project.source.propose') return { root: folder };
  // the artifact routes' own boundary: checked as text, then walked inside the folder; links may not lead out of it
  try { return { file: (await resolveSource(folder, String(args.path ?? ''))).abs }; }
  catch (error) { throw new Error(error instanceof BoundaryRefusal ? error.message : 'That file could not be read in this run\'s folder.'); }
}

/** A tool call's id for the engine: made from the conversation and the runtime's own call id, so a repeat is the same call. */
const callIdOf = (sessionId: string, callId: string): string => `c_${createHash('sha256').update(`${sessionId}\0${callId}`).digest('hex').slice(0, 40)}`;

/**
 * The project tools for a turn of this conversation: undefined when it was not made for a shared run (the app's usual
 * tools apply), [] when it was and its run is not running (no tool of the app's at all), else one tool per action.
 */
export function sharedProjectHostTools(scheduler: AppSharedRunScheduler | undefined, engine: Pick<CoordinatorEngine, 'request'> | undefined, sessionId: string, folders?: SharedRunFolders): HostTool[] | undefined {
  if (!scheduler || !scheduler.isSharedConversation(sessionId)) return undefined;
  const run = scheduler.runOf(sessionId);
  if (!run || !engine) return [];
  const given = (run.tools ?? PROJECT_TOOLS).filter((t): t is ProjectTool => (PROJECT_TOOLS as readonly string[]).includes(t));
  return given.map((tool): HostTool => ({
    name: hostToolName(tool),
    description: `${PROJECT_TOOL_WORDS[tool]} Shared project action of this run.`,
    input: PROJECT_TOOL_SCHEMAS[tool],
    run: async (args, ctx) => {
      const callId = callIdOf(sessionId, ctx.callId);
      const local = await localFor(tool, args as Record<string, unknown>, sessionId, run.ref.projectId, folders);
      const r = await engine.request('agents.act', { projectId: run.ref.projectId as never, runId: run.ref.runId as never, attempt: run.ref.attempt, tool, input: args as Record<string, unknown>, callId, ...(local ? { local } : {}) });
      if (!r.ok) throw new Error(r.message || 'The shared project refused that.');
      if (r.wrote) await scheduler.noteTool(sessionId, r.text, `tool-${callId.slice(2, 26)}`);
      return r.text;
    },
  }));
}
