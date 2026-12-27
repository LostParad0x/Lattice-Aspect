import { redactSecrets } from '../agents/redact.js';
import { appOperation } from '../../shared/components-app-action.js';
import { conversationAccess, projectConversations, projectConversation, readConversation, sameSessionSend } from './conversations.js';
import { nativeMessage, projectProposal, storeReview } from './sitting-actions.js';
import { placeAppAction } from './review-actions.js';
import { moduleReport } from '../modules/routes.js';
import { sharedProjectOf } from '../local-media/agent-tools.js';
import { z } from 'zod';
import type { AppContext } from '../app.js';
import type { HostTool } from '../agents/managed/host-tools.js';
import type { ManagedSession } from '../../shared/unified.js';
import { NAVIGABLE_PANELS } from '../../shared/workspace-proposals.js';
import { isWatcherOperation, WATCHER_PROPOSAL_CHARS } from '../../shared/watcher-proposals.js';
import { watcherProposalStatus } from './watcher-proposals.js';

const input = z.object({ action: z.string().min(1).max(40), target: z.string().trim().min(1).max(120).optional(), value: z.string().min(1).max(WATCHER_PROPOSAL_CHARS).optional() }).strict();

const topics: Readonly<Record<string, string>> = {
  workspaces: 'list_workspaces returns visible IDs. create_workspace takes a name and opens an empty workspace. open_workspace takes its ID. arrange_workspace takes the open workspace ID and value tabs (group all panels as tabs) or recover (bring misplaced panels into view). open_panel takes one of: ' + NAVIGABLE_PANELS.join(', '),
  projects: 'list_projects and open_project work with the assigned project. propose_project takes the project name in target and a starter ID (web-app, research, writing or existing-code) in the first line of value. Optionally put a full folder inside the configured project roots on the next line. The person can also Browse on the review card. Approval creates the shown local project without a team.',
  notes: 'list_notes lists this project’s app notes. Put its next offset in target. read_note and open_note take a listed ID. Continue reading with its next offset in value. create_note takes the project ID and value with the title on the first line and the body below. append_note takes a listed note ID and the proposed paragraph in value.',
  teams: 'list_teams and open_team use project teams. create_team proposes a new team containing this conversation. Use the project ID and put the team name on the first line of value and its objective below. For a team you belong to, list_members, list_decisions, list_tasks, list_rooms and watcher_status take its ID. open_task and open_room take teamID/itemID. create_task, create_room and record_decision propose a title or decision in value. add_teammate proposes an existing managed conversation ID in value. pause_watcher and resume_watcher take the team ID.',
  watcher: 'Use a team ID in target. watcher_status lists teammates, sources, limits and eligible MCP connections without secrets. arm_watcher proposes a new Watcher. Optional JSON value has participant (teammate @handle or ID, omit for a new conversation), sources, judgement, and caps (messagesPerHour, wakesPerHour, coalesceSec). change_watcher_sources takes JSON value with sources, for example {"sources":{"files":{"on":true,"roles":["Editor"]}}}. Empty roles mean every eligible teammate. To arm, edit or stop an outside source, use {"outside":{"source":"webhook","action":"arm","roles":["Editor"]}}. MCP takes source mcp and the connection ID and exact resource URI on arm. Edit can keep its current connection and resource. Stop takes only source and action. wake_watcher takes JSON value with recipients (teammate @handles or IDs) and message. Every proposal waits for the owner’s approval card.',
  conversations: 'list_conversations, read_conversation and open_conversation use your project and separately approved conversations. For a named outside session call request_conversation_access with its name in target, even if list_projects is empty. The owner chooses one session. Once approved, list again. Use the listed ID in target and the next cursor in value to read further. Native delivery depends on the listed send option. send_message takes a conversation ID and proposes the exact message in value. Sending may start a provider turn.',
  setup: 'open_setup takes voice, local-models, local-media or collaboration. It opens the feature’s own controls. open_shared_project opens the shared project linked to your local project. setup_progress reads saved setup job states. Starting a call, connecting a peer and accepting an installer use the person’s controls.',
  releases: 'Use issues_read for release status and notes. draft_release takes the current project ID and a value with the release label and channel on separate lines. The draft is local and initially has no builds.',
  settings: 'open_settings takes modules, voice or usage. list_modules shows current and next-start states. enable_module and disable_module propose a next-start change by module ID. list_themes lists theme IDs and preview_theme reads a saved theme’s appearance by ID. apply_theme takes a workspace ID and a theme ID in value.',
};
export function workspaceAgentTool(ctx: AppContext, session: ManagedSession, actionId: string): HostTool {
  const projectAtStart = session.projectId;
  async function execute({ action, target, value }: z.infer<typeof input>, callId: string, nativeTurnId?: string): Promise<string> {
    if (value !== undefined && value.length > 2000 && !isWatcherOperation(action)) throw new Error('This action takes at most 2,000 characters in value.');
    if (value !== undefined && action !== 'send_message') value = value.trim();
    const current = ctx.agents.managed?.get(session.id);
    if (!current || current.archivedAt || current.projectId !== projectAtStart) throw new Error('The conversation or its project changed. Start a new turn to use the current scope.');
    const visible = () => ctx.workspaces.payload().state.workspaces.filter(w => !w.projectId || w.projectId === session.projectId);
    const turn = { actionId, callId, nativeTurnId };
    if (action === 'request_conversation_access') {
      if (!target || value) throw new Error('Put the name of the requested native conversation in target.');
      return storeReview(ctx, current, conversationAccess(current, target), turn);
    }
    if (action === 'propose_project') {
      const [starter = 'web-app', folder = '', extra] = value?.split('\n') ?? [];
      if (extra !== undefined || !target) throw new Error('Give a name, starter and optional folder as described in help.');
      return storeReview(ctx, current, await projectProposal(ctx, current, target, starter, folder, folder ? 'roots' : 'choose'), turn);
    }
    if (action === 'send_message' && target?.includes(':')) {
      return storeReview(ctx, current, await nativeMessage(ctx, current, target, value ?? ''), turn);
    }
    const reviewed = appOperation.safeParse(action);
    if (reviewed.success) {
      if (!target) throw new Error('Choose the target from its list.');
      return placeAppAction(ctx, current, reviewed.data, target, value ?? '', turn);
    }
    if (value !== undefined && action !== 'read_note' && action !== 'read_conversation' && action !== 'arrange_workspace') throw new Error('This action takes no value. Use help to see its arguments.');
    if (action === 'help') {
      if (!target) return 'Call help with a topic in target: ' + Object.keys(topics).join(', ') + '. For example, create_workspace takes a name in target. Proposed changes wait for the person’s approval.';
      if (!Object.hasOwn(topics, target)) throw new Error('Choose a topic listed by help.');
      return topics[target]!;
    }
    if (action === 'setup_progress') {
      return JSON.stringify({ voice: ctx.voice?.setup.downloader.view()?.state ?? null, localModels: ctx.localOneClick?.view()?.state ?? null, media: ctx.localMedia?.installer.view()?.state ?? null });
    }
    if (action === 'open_setup') {
      if (target !== 'voice' && target !== 'local-models' && target !== 'local-media' && target !== 'collaboration') throw new Error('Choose a feature from help for setup.');
      if (!ctx.modules.on(target)) throw new Error('This module is off. Review its settings before opening it.');
      return ctx.agentNavigation.request({ type: 'open-setup', feature: target });
    }
    if (action === 'open_shared_project') {
      if (target) throw new Error('This action takes no target. It opens the shared project linked to your own project.');
      const projectId = sharedProjectOf(ctx, current);
      const project = projectId && ctx.collab?.projects().projects.find(p => p.projectId === projectId && p.localProjectId === current.projectId && p.joined && !p.ended);
      if (!project || !ctx.store.state.projects.some(p => p.id === current.projectId && !p.archived)) throw new Error('This conversation has no active linked shared project.');
      return ctx.agentNavigation.request({ type: 'open-shared-project', projectId: project.projectId });
    }
    if (action === 'list_workspaces') return JSON.stringify(visible().map(w => ({ id: w.id, name: w.name })));
    if (['list_teams', 'open_team', 'list_members', 'list_decisions', 'list_tasks', 'open_task', 'list_rooms', 'open_room', 'watcher_status'].includes(action)) {
      const teams = session.projectId ? ctx.rooms.teams.list({}).filter(t => !t.archivedAt && t.projectId === session.projectId) : [];
      if (action === 'list_teams') return JSON.stringify(teams.map(({ id, name }) => ({ id, name })));
      const [teamId, itemId, extra] = (target ?? '').split('/');
      if (!teamId || extra !== undefined || !teams.some(t => t.id === teamId)) throw new Error('Choose a team from list_teams.');
      if (action === 'open_team') return ctx.agentNavigation.request({ type: 'open-team', teamId, view: 'overview' });
      const snap = ctx.rooms.teams.snapshot(teamId);
      if (!snap.participants.some(p => !p.removedAt && p.sessionId === session.id)) throw new Error('This agent is not a member of that team.');
      if (action === 'list_members') return JSON.stringify(snap.participants.filter(p => !p.removedAt).map(p => ({ id: p.id, handle: p.handle, role: redactSecrets(p.role), provider: p.provider })));
      if (action === 'list_decisions') return JSON.stringify(snap.team.decisions.filter(d => !d.revokedAt).slice(-25).map(d => ({ number: d.number, text: redactSecrets(d.text), at: d.at })));
      if (action === 'list_tasks') return JSON.stringify(snap.tasks.map(({ id, title, status }) => ({ id, title, status })));
      if (action === 'list_rooms') return JSON.stringify(snap.conversations.map(({ id, title }) => ({ id, title })));
      if (action === 'watcher_status') return JSON.stringify(watcherProposalStatus(ctx, teamId));
      if (action === 'open_task' && itemId && snap.tasks.some(t => t.id === itemId)) return ctx.agentNavigation.request({ type: 'open-task', teamId, taskId: itemId });
      if (action === 'open_room' && itemId && snap.conversations.some(r => r.id === itemId)) return ctx.agentNavigation.request({ type: 'open-room', roomId: itemId });
      throw new Error('Use a team ID and an item ID from its list, separated by /.');
    }
    if (action === 'list_notes' || action === 'read_note' || action === 'open_note') {
      const project = ctx.store.state.projects.find(p => p.id === session.projectId && !p.archived);
      const notes = project ? ctx.notes.listNotes({ projectId: project.id }) : [];
      const offsetText = action === 'list_notes' ? target : value;
      if (offsetText !== undefined && !/^(0|[1-9][0-9]{0,5})$/.test(offsetText)) throw new Error('Use the numeric offset returned by the previous page.');
      const offset = Number(offsetText ?? 0);
      if (action === 'list_notes') return JSON.stringify({ notes: notes.slice(offset, offset + 200).map(n => ({ id: n.id, title: redactSecrets(n.title) })), next: notes.length > offset + 200 ? offset + 200 : null });
      const item = notes.find(n => n.id === target);
      if (!item) throw new Error('Choose a note from this project.');
      if (action === 'open_note') return ctx.agentNavigation.request({ type: 'open-note', noteId: item.id });
      const note = ctx.notes.getNote(item.id);
      const clean = redactSecrets(note.body);
      return JSON.stringify({ id: note.id, title: redactSecrets(note.title), body: clean.slice(offset, offset + 8000), next: clean.length > offset + 8000 ? offset + 8000 : null });
    }
    if (action === 'list_conversations') {
      const agents = await projectConversations(ctx, current);
      return JSON.stringify(agents.map((a, index) => ({ ...(index === 0 ? { outside: 'For a named session missing here, call request_conversation_access with its name in target.' } : {}), id: a.managedId ?? a.key, title: redactSecrets(a.title), provider: a.provider,
        send: a.managedId ? 'approval card' : sameSessionSend(a)?.label ?? a.sendBlockedReason ?? 'Read only' })));
    }
    if (action === 'open_conversation' || action === 'read_conversation') {
      const agent = await projectConversation(ctx, current, target);
      if (action === 'read_conversation') return readConversation(ctx, agent, value);
      return ctx.agentNavigation.request({ type: 'open-managed', sessionKey: agent.key });
    }
    if (action === 'open_settings') {
      if (target !== 'modules' && target !== 'voice' && target !== 'usage') throw new Error('Choose modules, voice or usage.');
      return ctx.agentNavigation.request({ type: 'open-settings', section: target });
    }
    if (action === 'list_modules') return JSON.stringify(moduleReport(ctx).modules.map(({ id, label, on, next, forcedOff, needs }) => ({ id, label, on, next, forcedOff, needs })));
    if (action === 'list_themes') return JSON.stringify(ctx.themes.names());
    if (action === 'preview_theme') {
      const preview = target && ctx.themes.preview(target);
      if (!preview) throw new Error('Choose a theme ID from list_themes.');
      return JSON.stringify({ ...preview, name: redactSecrets(preview.name) });
    }
    if (action === 'list_projects' || action === 'open_project') {
      const project = ctx.store.state.projects.find(p => p.id === session.projectId && !p.archived);
      if (action === 'list_projects') return JSON.stringify(project ? [{ id: project.id, name: project.name, folder: project.rootPath }] : []);
      if (!project || target !== project.id) throw new Error('Choose a project from list_projects.');
      return ctx.agentNavigation.request({ type: 'open-project', projectId: project.id });
    }
    if (!target) throw new Error('Give a target for this action.');
    if (action === 'create_workspace') {
      if (target.length > 60) throw new Error('Use a workspace name of 60 characters or fewer.');
      return ctx.agentNavigation.request({ type: 'new-workspace', template: 'empty', name: target });
    }
    if (action === 'open_workspace') {
      if (!visible().some(w => w.id === target)) throw new Error('Choose a workspace ID from list_workspaces.');
      return ctx.agentNavigation.request({ type: 'switch-workspace', workspaceId: target });
    }
    if (action === 'arrange_workspace') {
      if (!visible().some(w => w.id === target)) throw new Error('Choose a workspace ID from list_workspaces.');
      if (value !== 'tabs' && value !== 'recover') throw new Error('Choose tabs or recover for the open workspace.');
      return ctx.agentNavigation.request({ type: 'arrange-workspace', workspaceId: target, mode: value });
    }
    if (action !== 'open_panel') throw new Error('Unknown action. Call help to see the available actions.');
    if (!NAVIGABLE_PANELS.includes(target)) throw new Error('Choose a panel type from help.');
    return ctx.agentNavigation.request({ type: 'open-panel', panel: target });
  }
  // A runtime can redeliver a call or retry before the page acknowledges. One turn owns one such tool instance.
  const calls = new Map<string, { args: string; result: Promise<string> }>();
  const tool: HostTool<typeof input> = {
    name: 'lattice_app', description: 'Use Lattice Aspect. Call help for actions. Create or open workspaces, open panels and inspect setup. Request a named outside native session through request_conversation_access.', input,
    run(args, { callId, nativeTurnId }) {
      const signature = JSON.stringify([args.action, args.target, args.value]);
      const prior = calls.get(callId);
      if (prior) {
        if (prior.args !== signature) throw new Error('This tool call ID already belongs to another action.');
        return prior.result;
      }
      const result = execute(args, callId, nativeTurnId);
      calls.set(callId, { args: signature, result });
      return result;
    },
  };
  return tool as unknown as HostTool;
}
