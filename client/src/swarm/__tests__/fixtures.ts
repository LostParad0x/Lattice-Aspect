import type { SwarmStateResponse } from '../../api';
import type { SwarmAvailability, SwarmRunView } from '../model';

/** Stand-in Swarm state for the redesign's tests (2026-12-09): one project, the person's own agents, runs as asked. */

export const NOW = Date.parse('2026-12-09T13:00:00.000Z');
export const iso = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();

type Agent = SwarmStateResponse['agents'][number];

export function agent(id: string, title: string, provider: string, extra: Partial<Agent> = {}): Agent {
  return { agentId: id, managedSessionId: `ms_${id}`, title, provider, execution: 'idle', wakeMode: 'native_managed', pendingMailCount: 0, ...extra };
}

export function availability(over: Partial<SwarmAvailability['runtimes']> = {}, agents: SwarmAvailability['agents'] = []): SwarmAvailability {
  return { runtimes: { claude: null, codex: null, antigravity: null, grok: 'Not signed in', opencode: 'Not installed', local: 'No local model running', ...over }, agents };
}

export function busyRun(over: Partial<SwarmRunView> = {}): SwarmRunView {
  return {
    id: 'run_busy',
    projectId: 'contract_lodestone',
    title: 'Gamepad menus',
    status: 'running',
    objective: 'Add gamepad support to the menus.\n\nTeam set up in Lattice Aspect:\n- You are the Coordinator.',
    baseBranch: 'main',
    leadAgentId: 'ag_lead',
    leadMode: 'scoped',
    leadLabel: 'Coordinator',
    leadProvider: 'claude',
    createdAt: iso(34),
    updatedAt: iso(1),
    grant: { runId: 'run_busy', state: 'active', authorizedBy: 'owner', authorizedAt: iso(38), expiresAt: new Date(NOW + 82 * 60_000).toISOString(), allowScopedWorkers: true, autoWakeCoordinator: true, maxAgents: 6, maxParallel: 3, maxDispatches: 20, dispatchesUsed: 5, wakesUsed: 1 } as SwarmRunView['grant'],
    bindings: [
      { runId: 'run_busy', agentId: 'ag_lead', managedSessionId: 'ms_lead', kind: 'scoped_worker', worktreePath: 'C:/wt/lead', branch: 'swarm/lead', contextScopeHash: 'h', attachedAt: iso(34) },
      { runId: 'run_busy', agentId: 'ag_b1', managedSessionId: 'ms_b1', kind: 'scoped_worker', worktreePath: 'C:/wt/b1', branch: 'swarm/b1', contextScopeHash: 'h', attachedAt: iso(33) },
      { runId: 'run_busy', agentId: 'ag_b2', managedSessionId: 'ms_b2', kind: 'attached_existing', worktreePath: 'C:/dev/lodestone', contextScopeHash: 'h', attachedAt: iso(33) },
      { runId: 'run_busy', agentId: 'ag_rev', managedSessionId: 'ms_rev', kind: 'scoped_worker', worktreePath: 'C:/wt/rev', branch: 'swarm/rev', contextScopeHash: 'h', attachedAt: iso(32) },
    ],
    runningAgentIds: ['ag_lead', 'ag_b1'],
    activeAgentIds: ['ag_lead', 'ag_b1', 'ag_b2', 'ag_rev'],
    tasks: [
      { id: 'task_1', runId: 'run_busy', assignedAgentId: 'ag_b1', title: 'Map focus order', description: '', dependsOnTaskIds: [], acceptanceCriteria: ['a'], status: 'completed', updatedAt: iso(20) },
      { id: 'task_2', runId: 'run_busy', assignedAgentId: 'ag_b2', title: 'Controller input layer', description: '', dependsOnTaskIds: [], acceptanceCriteria: ['a', 'b', 'c', 'd'], status: 'in_review', updatedAt: iso(8) },
      { id: 'task_3', runId: 'run_busy', assignedAgentId: 'ag_b1', title: 'Wire menus to the input layer', description: '', dependsOnTaskIds: ['task_2'], acceptanceCriteria: [], status: 'in_progress', updatedAt: iso(5) },
      { id: 'task_4', runId: 'run_busy', title: 'Tests for every screen', description: '', dependsOnTaskIds: ['task_3'], acceptanceCriteria: [], status: 'pending', updatedAt: iso(30) },
    ],
    ...over,
  } as SwarmRunView;
}

export function swarmState(runs: SwarmRunView[] = [], over: Partial<SwarmStateResponse> = {}): SwarmStateResponse {
  return {
    capturedAt: new Date(NOW).toISOString(),
    authoritativeStore: 'legacy-json',
    paused: false,
    orchestrationEnabled: true,
    worktreePoolEnabled: true,
    runtimeHostEnabled: true,
    issuesEnabled: true,
    projects: [{ id: 'proj_lodestone', contractId: 'contract_lodestone', name: 'Lodestone' }],
    agents: [
      agent('ag_lead', 'Swarm · Coordinator', 'claude', { managedSessionId: 'ms_lead', execution: 'running' }),
      agent('ag_b1', 'Swarm · Builder 1', 'codex', { managedSessionId: 'ms_b1', execution: 'running' }),
      agent('ag_b2', 'Input builder', 'antigravity', { managedSessionId: 'ms_b2' }),
      agent('ag_rev', 'Swarm · Reviewer', 'claude', { managedSessionId: 'ms_rev' }),
      agent('agent_owner', 'You', 'owner'),
    ],
    runs,
    mailbox: [
      { id: 'mail_q', recipientAgentId: 'agent_owner', senderKind: 'agent', senderId: 'ag_b2', runId: 'run_busy', taskId: 'task_2', kind: 'question', status: 'pending', summary: 'Should the B button close the pause menu?', createdAt: iso(3) },
      { id: 'mail_peer', recipientAgentId: 'ag_lead', senderKind: 'agent', senderId: 'ag_b1', runId: 'run_busy', kind: 'question', status: 'pending', summary: 'Which screens are in scope?', createdAt: iso(12) },
    ],
    reviews: [
      { id: 'rev_1', projectId: 'proj_lodestone', taskId: 'task_2', reviewerAgentId: 'ag_rev', targetRef: 'abc123', verdict: 'changes_requested', updatedAt: iso(6), findings: [
        { id: 'find_block', reviewId: 'rev_1', severity: 'blocking_defect', criterionRef: 'c1', summary: 'The B button does not close the pause menu.', evidence: 'e', status: 'open', updatedAt: iso(6) },
        { id: 'find_later', reviewId: 'rev_1', severity: 'follow_up_task', criterionRef: 'c2', summary: 'Map zoom still needs a mouse.', evidence: 'e', status: 'open', updatedAt: iso(6) },
      ] },
    ],
    decisions: [],
    quarantinedScopes: [],
    ...over,
  };
}
