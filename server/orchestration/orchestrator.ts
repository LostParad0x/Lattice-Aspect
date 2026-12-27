import { z } from 'zod';
import type { HostTool } from '../agents/managed/host-tools.js';
import { TOOL_BRIDGE_NAME } from '../agents/managed/turn-tools.js';
import type { TeamService } from './teams.js';
import { DELEGATE_RUNTIMES } from '../../shared/teams.js';
import { appToolsChannel } from '../../shared/runtime-contract.js';
import { SPEND_LINE } from './spend-cap.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';

/**
 * The Orchestrator's tools (2026-10-11, the owner’s "Agent Operations, Permissions & Orchestrator Roles" brief). They are the
 * Orchestrator's only way to act: each call is decided by the team service against the delegation scope the user set
 * (who it directs, what it may do, the configuration envelope and the run's limits), recorded with its outcome, and
 * answered once per provider call (a retried call gets the same answer). The tools exist only for the participant the
 * user made Orchestrator: a teammate never gets them, whatever it writes.
 */
export const ORCHESTRATOR_PROTOCOL = [
  'Orchestrator protocol (from Lattice Aspect): you direct this team\'s agents through the agentic_os tools (in Claude: mcp__agentic_os__<name>; in Codex: agentic_os_<name>). Every call is checked against the delegation scope the user gave you; a refused call changes nothing and says why.',
  '- Start with team_status. Plan with create_task: owners are your subordinates, never you; set depends_on for ordering. Start ready work with start_task, several at once when tasks do not depend on each other.',
  '- You are woken with a digest when subordinates finish, block, hand in work or propose routing. Route reviews with request_review, reassign with handoff or assign_task, decide teammates\' proposed routing with decide_proposal, and keep independent work moving when one task is blocked.',
  '- Ask the user with request_permission for anything beyond your scope (wider permissions, more agents or turns, a decision only they can make). Never claim a permission you were not given, and never ask a subordinate to act beyond its own permissions.',
  '- Your role is to direct: leave changes to project files to your subordinates. End each turn with report: what moved, what is blocked, and what needs the user.',
].join('\n');

/**
 * The protocol for an Orchestrator on any runtime that reaches Agentic OS's tools (upgrade plan 3.3, 2026-11-11): the same
 * words, with the tools named as that runtime sees them. Claude: its in-process server's names; Codex: its dynamic tools'
 * names; Grok, Local · Hermes and Gemini in Standard Local: the tool bridge's MCP server; Local · Strata: plain function
 * names beside its file tools.
 */
export function orchestratorProtocol(provider: Backend, config?: Partial<Pick<ManagedConfig, 'localRuntime' | 'access'>>): string {
  if (provider === 'claude' || provider === 'codex') return ORCHESTRATOR_PROTOCOL;
  const named = appToolsChannel(provider, config) === 'bridge' ? `the tools of the ${TOOL_BRIDGE_NAME} MCP server Lattice Aspect gives you, named as below (team_status, create_task and the rest)` : 'Lattice Aspect\'s tools beside your file tools, named as below (team_status, create_task and the rest)';
  const [first, ...rest] = ORCHESTRATOR_PROTOCOL.split('\n');
  return [first!.replace(/through the agentic_os tools \(in Claude: mcp__agentic_os__<name>; in Codex: agentic_os_<name>\)/, `through ${named}`), ...rest].join('\n');
}

/** The same protocol for an Orchestrator outside Agentic OS (Aura or Nova, 2026-10-25), which calls actions through the
 * MCP gateway's orchestrate tool and is never woken: it checks for updates itself. */
export const EXTERNAL_PROTOCOL = [
  'Call actions with the orchestrate tool (team_id, action, args, request_id). Every call is checked against the delegation scope the user gave you; a refused call changes nothing and says why. Reuse request_id only to retry the same call.',
  '- Start with team_status. Plan with create_task: owners are your subordinates, never you; set depends_on for ordering. Start ready work with start_task, several at once when tasks do not depend on each other.',
  '- You are not woken: call check_updates to see what subordinates finished, blocked, handed in or proposed, and what the user answered. It shows each update until you acknowledge it: pass the cursor from its answer as args {"after": <cursor>} on your next check_updates. Route reviews with request_review, reassign with handoff or assign_task, decide proposed routing with decide_proposal.',
  '- Ask the user with request_permission for anything beyond your scope. Never claim a permission you were not given. You cannot edit project files. Record progress with report: what moved, what is blocked, and what needs the user.',
  '- Read the team conversation with read_messages (conversation id from list_conversations) to see the agents\' full replies.',
].join('\n');

const taskRef = z.string().trim().regex(/^T\d{1,4}$/i, 'A task reference such as T3').describe('A task reference such as T3');
const agentRef = z.string().trim().min(1).max(25).describe('A subordinate\'s handle, without @');
const note = z.string().trim().max(2000);

export function orchestratorTools(teams: TeamService, teamId: string, pid: string): HostTool[] {
  // One wrapper: decided, audited and answered once per call (teams.orchCall).
  function tool<T extends z.ZodObject>(name: string, description: string, input: T, run: (args: z.infer<T>, callId: string) => Promise<string> | string): HostTool {
    const t: HostTool<T> = { name, description, input, run: (args, ctx) => teams.orchCall(teamId, pid, name, args as Record<string, unknown>, ctx.callId, () => run(args, ctx.callId)) };
    return t as unknown as HostTool;
  }
  return [
    tool('team_status', 'The team now: run state and remaining budget, your scope, each subordinate (state, current task, permissions), every task (status, owner, dependencies, why it waits, results), proposals waiting for a decision, and what waits for the user.', z.object({}), () => teams.orchStatus(teamId, pid)),
    tool('create_task', 'Add a task to the board (needs scope: create tasks). Owner: one of your subordinates. depends_on orders work; acceptance lists what done means.', z.object({ title: z.string().trim().min(3).max(200), detail: z.string().trim().max(4000).optional(), acceptance: z.array(z.string().trim().min(1).max(400)).max(12).optional(), kind: z.enum(['implement', 'review', 'verify', 'general']).optional(), owner: agentRef.optional(), depends_on: z.array(taskRef).max(12).optional() }), (a, callId) => teams.orchCreateTask(teamId, pid, a, callId)),
    tool('assign_task', 'Assign or reassign a task that is not running to a subordinate (needs scope: assign).', z.object({ task: taskRef, owner: agentRef }), (a) => teams.orchAssign(teamId, pid, a.task, a.owner)),
    tool('start_task', 'Start a ready task now: its owner receives the assignment (needs scope: start; uses one turn of the run budget). Its dependencies must be met. Start several independent tasks to run them in parallel.', z.object({ task: taskRef }), (a, callId) => teams.orchStart(teamId, pid, a.task, callId)),
    tool('set_task_status', 'Pause, resume (todo) or cancel a task that is not running (cancel needs scope: cancel).', z.object({ task: taskRef, status: z.enum(['paused', 'todo', 'cancelled']), reason: note.optional() }), (a) => teams.orchTaskStatus(teamId, pid, a.task, a.status, a.reason)),
    tool('pause_agent', 'Pause a subordinate: no new turns reach it until resumed; a running turn finishes (needs scope: control).', z.object({ agent: agentRef, reason: note.optional() }), (a) => teams.orchPause(teamId, pid, a.agent, true, a.reason)),
    tool('resume_agent', 'Resume a paused subordinate (needs scope: control).', z.object({ agent: agentRef }), (a) => teams.orchPause(teamId, pid, a.agent, false)),
    tool('stop_agent_turn', 'Stop a subordinate\'s running turn through its runtime\'s own interrupt (needs scope: control).', z.object({ agent: agentRef }), (a) => teams.orchStopTurn(teamId, pid, a.agent)),
    tool('request_review', 'Hand a task in for review by a subordinate: creates (or reopens) its review task (needs scope: routing). start: also start the review now.', z.object({ task: taskRef, reviewer: agentRef, note: note.optional(), start: z.boolean().optional() }), (a, callId) => teams.orchReview(teamId, pid, a, callId)),
    tool('handoff', 'Give a task that is not running to another subordinate, with a note (needs scope: routing).', z.object({ task: taskRef, to: agentRef, note: note.optional() }), (a) => teams.orchHandoff(teamId, pid, a.task, a.to, a.note)),
    tool('decide_proposal', 'Apply or dismiss a teammate\'s proposed routing (a handoff, review or change request waiting for a decision; ids from team_status). Needs scope: routing.', z.object({ action_id: z.string().trim().uuid(), apply: z.boolean() }), (a) => teams.orchDecide(teamId, pid, a.action_id, a.apply)),
    tool('message_agent', 'Send a message to a subordinate (in the team conversation) or to a standalone agent the user attached to your scope (needs scope: control; uses one turn of the run budget).', z.object({ agent: z.string().trim().min(1).max(64).describe('A subordinate\'s handle, or an attached agent\'s id from team_status'), text: z.string().trim().min(1).max(4000) }), (a, callId) => teams.orchMessage(teamId, pid, a.agent, a.text, callId)),
    tool('configure_agent', 'Change a subordinate\'s model, reasoning, role, filesystem access or network, within your configuration envelope. Anything wider becomes a request to the user instead.', z.object({ agent: agentRef, model: z.string().trim().min(1).max(200).optional(), effort: z.string().trim().min(1).max(30).optional(), role: z.enum(['review', 'edit', 'test']).optional(), access: z.enum(['standard', 'restricted']).optional(), network: z.enum(['off', 'ask', 'on']).optional() }), (a, callId) => teams.orchConfigure(teamId, pid, a, callId)),
    tool('create_agent', 'Create a new subordinate agent in this team (needs scope: create agents; limited count, runtimes and configuration envelope). Runtimes: claude, codex, antigravity (Gemini: Project Restricted, or Standard Local since 2026-11-08), grok (Standard Local only; review or edit), opencode (private Standard Local only; Network On; review, edit or test; native tools are not confined and root-session ACP requests use one-time owner answers), local (a Strata model: Project Restricted, review or edit; a hermes: model: Standard Local, network on). ' + SPEND_LINE, z.object({ provider: z.enum(DELEGATE_RUNTIMES as unknown as [Backend, ...Backend[]]), model: z.string().trim().min(1).max(200).optional(), effort: z.string().trim().min(1).max(30).optional(), handle: z.string().trim().regex(/^[a-z][a-z0-9-]{0,23}$/), title: z.string().trim().min(1).max(60).describe('Its role title, e.g. Implementer'), role: z.enum(['review', 'edit', 'test']), access: z.enum(['standard', 'restricted']).optional(), network: z.enum(['off', 'ask', 'on']).optional() }), (a, callId) => teams.orchCreateAgent(teamId, pid, a, callId)),
    tool('integrate_task', 'Integrate a done task\'s reviewed changes into the project (needs scope: integrate). Only the changes made for the task are included; conflicts and unexpected changes wait for the user.', z.object({ task: taskRef }), (a) => teams.orchIntegrate(teamId, pid, a.task)),
    tool('request_permission', 'Ask the user for something beyond your scope: a wider permission for a subordinate, more agents or turns, or a decision only they can make. It waits in their "Needs you" list; you are told when they answer.', z.object({ kind: z.enum(['permission', 'resources', 'decision']), title: z.string().trim().min(4).max(200), detail: z.string().trim().min(4).max(2000), agent: agentRef.optional(), policy: z.enum(['review', 'workspace']).optional(), access: z.enum(['standard', 'restricted']).optional(), network: z.enum(['off', 'ask', 'on']).optional(), options: z.array(z.string().trim().min(1).max(200)).max(6).optional() }), (a) => teams.orchRequest(teamId, pid, a)),
    tool('report', 'Record your progress report for the user: what moved, what is blocked, what needs them. Shown at the top of the team.', z.object({ summary: z.string().trim().min(4).max(3000) }), (a) => teams.orchReport(teamId, pid, a.summary)),
  ];
}
