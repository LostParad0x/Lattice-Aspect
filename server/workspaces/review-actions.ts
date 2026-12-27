import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { AppContext } from '../app.js';
import { planModuleSwitch, saveModuleSwitch } from '../modules/routes.js';
import { MODULES, isModuleId, moduleLabel } from '../../shared/modules.js';
import { coded } from '../lib/http.js';
import { ownerLabel } from '../lib/owner.js';
import { noteCreateSchema, noteUpdateSchema } from '../notes/store.js';
import { sendManaged } from '../agents/managed/send.js';
import { redactSecrets } from '../agents/redact.js';
import type { ComponentActionPort, ComponentActionResult, ComponentPress } from '../agents/managed/component-actions.js';
import { appActionBody, appActionClosed, APP_ACTION_TYPE, type AppActionBody } from '../../shared/components-app-action.js';
import type { ManagedSession } from '../../shared/unified.js';
import { recordText } from '../agents/managed/record-text.js';

import { selectedAccess } from './conversations.js';
import { nativeMessage, projectProposal, executeSittingAction } from './sitting-actions.js';
import { isWatcherOperation, type WatcherProposal } from '../../shared/watcher-proposals.js';
import { parseWatcherProposal, planWatcherProposal, watcherReviewRefusal, watcherReviewStale } from './watcher-proposals.js';

type Operation = AppActionBody['operation'];
const fingerprint = (fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const stale = () => coded('The target or its settings changed. Ask for a new card.', 'STALE');

const networkModuleEffect: Partial<Record<string, string>> = {
  remote: 'Enables access to this PC for devices you pair through the configured Tailscale door. An existing door and paired devices can resume access. This card neither sets up the door nor pairs a device.',
  'mcp-gateway': 'Enables the gateway integration for assistants with valid keys and their granted scopes. An already configured gateway can serve those assistants. This card issues no key and grants no access.',
  collaboration: 'Enables the engine that connects invited peers to shared projects. Existing sharing or hosting can resume. This card does not share a project, invite a peer or join a project.',
};
const moduleOperation = (operation: Operation) => operation === 'enable_module' || operation === 'disable_module';

function describe(ctx: AppContext, caller: ManagedSession, operation: Operation, targetId: string, value: string, door: boolean, savedWatcher?: WatcherProposal): AppActionBody {
  if (caller.archivedAt || (!caller.projectId && !['apply_theme', 'enable_module', 'disable_module'].includes(operation))) throw coded('This action needs an active conversation assigned to a project.', 'FORBIDDEN');
  let targetName: string, identity: unknown, detail: string | undefined;
  if (operation === 'append_note') {
    const project = ctx.store.state.projects.find(p => p.id === caller.projectId && !p.archived);
    const scoped = project && ctx.notes.listNotes({ projectId: project.id }).find(n => n.id === targetId);
    if (!scoped) throw coded('Choose a note from this project.', 'FORBIDDEN');
    if (!value.trim()) throw coded('Include the text to append.', 'BAD_REQUEST');
    targetName = scoped.title || 'Untitled note';
    detail = 'Adds a paragraph to the existing project note. Changes to the note require a fresh review.';
    identity = [scoped.projectId, scoped.revision];
  } else if (operation === 'create_note' || operation === 'draft_release' || operation === 'create_team') {
    const project = ctx.store.state.projects.find(p => p.id === targetId && p.id === caller.projectId && !p.archived);
    if (!project) throw coded('Choose the current project from list_projects.', 'FORBIDDEN');
    targetName = project.name; identity = project.id;
    const [title, channel, extra] = value.split('\n');
    if (operation === 'create_team') {
      if (!project.rootPath) throw coded('Choose a project with a folder.', 'BAD_REQUEST');
      const [name, ...lines] = value.split('\n');
      ctx.rooms.teams.checkCreate({ name: name ?? '', objective: lines.join('\n'), participants: [{}] });
      detail = 'The first line names the new team. The remaining text is its objective. The initial teammate is ' + caller.title + ' (' + caller.provider + ', ' + caller.config.model + '). Creates the main team conversation. Sending and starting work are separate choices.';
      identity = [project.rootPath, caller.cwd, caller.title, caller.configVersion, caller.config.model, caller.binding.nativeId];
    } else if (operation === 'create_note') {
      if (!title?.trim() || title.length > 200) throw coded('Use the first line as a title, up to 200 characters. Put the note text below it.', 'BAD_REQUEST');
      detail = 'The first line becomes the title. The rest is saved in this project’s Lattice notes.';
    } else {
      if (!ctx.issues || !ctx.modules.on('issues')) throw coded('Issues and Releases is unavailable.', 'UNAVAILABLE');
      if (!title?.trim() || !channel?.trim() || title.length > 60 || channel.length > 60 || extra !== undefined) throw coded('Supply the release label and its channel on separate lines, up to 60 characters each.', 'BAD_REQUEST');
      detail = 'Release label: ' + title + '. Channel: ' + channel + '. Creates an empty draft on this PC. No builds are attached or published.';
    }
  } else if (operation === 'enable_module' || operation === 'disable_module') {
    if (!isModuleId(targetId) || value) throw coded('Choose one module ID from list_modules.', 'BAD_REQUEST');
    const on = operation === 'enable_module', plan = planModuleSwitch(ctx, targetId, on, door);
    if (plan.next === on && !plan.alsoOff.length) throw coded('This choice is already saved for the next start.', 'CONFLICT');
    const module = MODULES.find(m => m.id === targetId)!;
    targetName = plan.label;
    detail = (on ? networkModuleEffect[targetId] ?? module.about : module.offStops) + (plan.alsoOff.length ? ' Also turns off ' + plan.alsoOff.map(moduleLabel).join(', ') + '.' : '') + ' Saves the module preference on this PC. The change takes effect at the next start.';
    identity = [plan.next, plan.alsoOff, detail];
  } else if (operation === 'apply_theme') {
    const workspace = ctx.workspaces.get(targetId), theme = ctx.themes.workspaceChoice(value);
    if (!workspace || (workspace.projectId && workspace.projectId !== caller.projectId) || !theme) throw coded('Choose a visible workspace and a theme from list_themes.', 'FORBIDDEN');
    targetName = theme.name + ' to ' + workspace.name;
    identity = [workspace.projectId, theme.ref, theme.baseRev];
  } else if (operation === 'send_message') {
    const to = ctx.agents.managed?.get(targetId);
    if (!to || to.archivedAt || to.projectId !== caller.projectId) throw coded('Choose an active conversation from this project.', 'FORBIDDEN');
    if (!value.trim()) throw coded('Include the exact message to put on the card.', 'BAD_REQUEST');
    targetName = to.title + ' (' + to.provider + ', ' + to.config.model + ')';
    const name = redactSecrets(caller.title).replace(/[\r\n[\]]/g, ' ').trim() || 'Unnamed agent';
    detail = `[Agent ${name} (${caller.provider}), via Lattice Aspect]`;
    identity = [to.projectId, to.provider, to.configVersion, to.config.model, to.binding.nativeId, to.cwd, detail];
  } else {
    const team = ctx.rooms.teams.list({}).find(t => t.id === targetId && !t.archivedAt && t.projectId === caller.projectId);
    if (!team) throw coded('Choose a team in this project.', 'FORBIDDEN');
    const snap = ctx.rooms.teams.snapshot(team.id);
    if (!snap.participants.some(p => !p.removedAt && p.sessionId === caller.id)) throw coded('This agent is not a member of that team.', 'FORBIDDEN');
    targetName = team.name;
    if (isWatcherOperation(operation)) {
      const watcher = savedWatcher ?? parseWatcherProposal(operation, value);
      const review = planWatcherProposal(ctx, team.id, watcher);
      return { operation, targetId, targetName: recordText(targetName), watcher, value: review.text, ...(review.detail ? { detail: review.detail } : {}), fingerprint: fingerprint([caller.id, caller.projectId, operation, targetId, targetName, review.fingerprint]) };
    }
    if (operation === 'add_teammate') {
      const candidate = ctx.agents.managed?.get(value);
      if (!candidate || candidate.archivedAt || candidate.projectId !== caller.projectId) throw coded('Choose an active conversation in this project.', 'FORBIDDEN');
      if (snap.participants.some(p => !p.removedAt && p.sessionId === value)) throw coded('This conversation is already in the team.', 'CONFLICT');
      const rooms = snap.conversations.map(r => [r.id, r.title]);
      targetName = team.name;
      detail = 'Add ' + candidate.title + ' (' + candidate.provider + ', ' + candidate.config.model + ') to ' + (rooms.map(r => r[1]).join(', ') || 'this team') + '. Its first delivery can include earlier room messages. This press adds the teammate and sends no message.';
      if (detail.length > 1600) throw coded('Review this roster change in the Team panel to see every conversation.', 'BAD_REQUEST');
      identity = [candidate.id, candidate.title, candidate.configVersion, candidate.binding.nativeId, candidate.config.model, candidate.cwd, rooms, snap.participants.map(p => [p.id, p.handle, p.role, p.removedAt])];
    } else if (operation === 'create_task' || operation === 'create_room' || operation === 'record_decision') {
      const limit = operation === 'create_task' ? 120 : operation === 'create_room' ? 160 : 1000;
      if (!value.trim() || value.length > limit) throw coded('Include text between 1 and ' + limit + ' characters.', 'BAD_REQUEST');
      if (operation === 'create_room') {
        const members = snap.participants.filter(p => !p.removedAt);
        detail = 'Participants: ' + members.map(p => '@' + p.handle).join(', ') + '. Creating the conversation sends no message.';
        identity = members.map(p => [p.id, p.handle, p.sessionId]);
      } else {
        identity = team.projectId;
      }
    } else {
      if (value) throw coded('A Watcher proposal takes only its team ID.', 'BAD_REQUEST');
      const watcher = snap.team.watcher;
      if (!watcher || !!watcher.paused === (operation === 'pause_watcher')) throw coded('That Watcher change is unavailable or already in effect.', 'CONFLICT');
      identity = [team.projectId, watcher.updatedAt, watcher.participantId, watcher.sources, watcher.judgement, watcher.caps];
    }
  }
  return { operation, targetId, targetName, value, ...(detail ? { detail } : {}), fingerprint: fingerprint([caller.id, caller.projectId, operation, targetId, targetName, value, identity]) };
}

export function placeAppAction(ctx: AppContext, caller: ManagedSession, operation: Operation, target: string, value: string, turn: { actionId: string; callId: string; nativeTurnId?: string }): string {
  const managed = ctx.agents.managed;
  if (!managed) throw coded('Managed conversations are unavailable.', 'UNAVAILABLE');
  const body = describe(ctx, caller, operation, target, value, false); // A proposal saves no module setting.
  const card = managed.placeComponent({ sessionId: caller.id, type: APP_ACTION_TYPE, body, turn: { ...turn, tool: 'lattice_app' } });
  return 'Review card ' + card.id + ' is in this conversation. The person can approve or decline it. Nothing has run.';
}

export function appActionPort(ctx: AppContext): ComponentActionPort {
  function checkReviewPlace({ record, place }: ComponentPress) {
    if (!place.door) return;
    const body = appActionBody.parse(record.body);
    if (!moduleOperation(body.operation) || !Object.hasOwn(networkModuleEffect, body.targetId)) throw coded('Review this action on the PC.', 'FORBIDDEN');
  }
  async function current({ record, place }: ComponentPress): Promise<AppActionBody> {
    if (record.type !== APP_ACTION_TYPE || record.origin.kind !== 'agent' || record.origin.tool !== 'lattice_app' || record.origin.sessionId !== record.sessionId) throw coded('This action requires its original conversation.', 'FORBIDDEN');
    const caller = ctx.agents.managed?.get(record.sessionId);
    if (!caller || caller.projectId !== record.scope?.projectId || caller.archivedAt) throw stale();
    const body = appActionBody.parse(record.body);
    if (body.watcher) {
      let reviewed: AppActionBody;
      try { reviewed = describe(ctx, caller, body.operation, body.targetId, body.value, place.door, body.watcher); } catch (error) { throw watcherReviewRefusal(error); }
      if (!isDeepStrictEqual(reviewed, body)) throw watcherReviewStale();
      return reviewed;
    }
    if (body.operation === 'new_project' && (!body.folderSource || body.folderSource === 'choose')) throw coded('Choose and review a folder first.', 'BAD_REQUEST');
    const reviewed = body.operation === 'conversation_access' ? await selectedAccess(ctx, caller, body.value, body.targetId)
      : body.operation === 'native_message' ? await nativeMessage(ctx, caller, body.targetId, body.value)
      : body.operation === 'new_project' ? await projectProposal(ctx, caller, body.targetName, body.targetId, body.value, body.folderSource!)
      : describe(ctx, caller, body.operation, body.targetId, body.value, place.door);
    if (reviewed.fingerprint !== body.fingerprint || ((body.operation === 'native_message' || body.operation === 'conversation_access') && !isDeepStrictEqual(reviewed, body))) throw stale();
    return reviewed;
  }
  return {
    async precheck(press) {
      if (appActionClosed(press.record)) return { ok: false, error: coded('This card has already been decided.', 'CONFLICT') };
      try {
        checkReviewPlace(press);
        if (press.action === 'decline') return { ok: true };
        if (press.action !== 'approve') return { ok: false, error: coded('Unknown action.', 'BAD_REQUEST') };
        await current(press);
        return { ok: true };
      } catch (error) { return { ok: false, error: error as Error }; }
    },
    async run(press): Promise<ComponentActionResult> {
      checkReviewPlace(press);
      if (press.action === 'decline') return { status: 'done', outcome: { result: 'Declined' } };
      if (press.action !== 'approve') return { status: 'refused', reason: 'This card requires an approval press.' };
      const body = await current(press);
      if (body.operation === 'conversation_access') return { status: 'done', outcome: { grant: body.fingerprint, result: 'Read access approved for one hour. Tell the agent to continue.' } };
      if (body.operation === 'native_message' || body.operation === 'new_project') return executeSittingAction(ctx, press.record.sessionId, body, press.record.id);
      const key = 'app-review:' + press.record.id;
      if (body.watcher) {
        const plan = planWatcherProposal(ctx, body.targetId, body.watcher);
        const result = await plan.execute(key, () => {
          const caller = ctx.agents.managed?.get(press.record.sessionId);
          if (!caller || caller.projectId !== press.record.scope?.projectId || caller.archivedAt) throw watcherReviewStale();
          let reviewed: AppActionBody;
          try { reviewed = describe(ctx, caller, body.operation, body.targetId, body.value, press.place.door, body.watcher); } catch (error) { throw watcherReviewRefusal(error); }
          if (!isDeepStrictEqual(reviewed, body)) throw watcherReviewStale();
        }, press.place.door ? undefined : press.place.showWebhookSecret);
        return { status: 'done', outcome: { result: result.slice(0, 300) } };
      }
      if (body.operation === 'enable_module' || body.operation === 'disable_module') {
        if (!isModuleId(body.targetId)) throw stale();
        const change = saveModuleSwitch(ctx, body.targetId, body.operation === 'enable_module', press.place.door);
        return { status: 'done', outcome: { result: change.message.slice(0, 300) } };
      }
      if (body.operation === 'apply_theme') {
        const theme = ctx.themes.workspaceChoice(body.value);
        if (!theme) throw stale();
        ctx.themes.assign({ scope: 'workspace', workspaceId: body.targetId }, { mode: 'fixed', ref: theme.ref }, { profile: 'desktop', baseRev: theme.baseRev, opId: press.record.id });
        return { status: 'done', outcome: { result: 'Theme saved for this workspace' } };
      }
      if (body.operation === 'create_team') {
        const [name, ...lines] = body.value.split('\n');
        const result = ctx.rooms.teams.create({ idempotencyKey: key, projectId: body.targetId, name: name!, objective: lines.join('\n'), participants: [{ sessionId: press.record.sessionId }], conversationTitle: 'Team conversation' });
        return { status: 'done', outcome: { teamId: result.team.id, result: 'Team and its conversation created' } };
      }
      if (body.operation === 'draft_release') {
        if (!ctx.issues) throw stale();
        const [label, channel] = body.value.split('\n');
        const { release } = ctx.issues.createRelease(body.targetId, { idempotencyKey: key, label: label!.trim(), channel: channel!.trim(), buildIds: [], notesDraft: '' }, { kind: 'owner', id: 'owner', label: ownerLabel(), via: 'page' });
        return { status: 'done', outcome: { releaseId: release.id, result: 'Draft release created' } };
      }
      if (body.operation === 'create_note') {
        const [title, ...lines] = body.value.split('\n');
        const note = ctx.notes.createNote(noteCreateSchema.parse({ title, body: lines.join('\n'), projectId: body.targetId }));
        return { status: 'done', outcome: { noteId: note.id, result: 'Project note created' } };
      }
      if (body.operation === 'append_note') {
        const note = ctx.notes.getNote(body.targetId);
        const contents = note.body ? note.body + '\n\n' + body.value : body.value;
        ctx.notes.updateNote(note.id, noteUpdateSchema.parse({ baseRevision: note.revision, body: contents }));
        return { status: 'done', outcome: { noteId: note.id, result: 'Text added to the note' } };
      }
      if (body.operation === 'add_teammate') {
        ctx.rooms.teams.addParticipant(body.targetId, { sessionId: body.value, role: 'Teammate' });
        return { status: 'done', outcome: { result: 'Teammate added' } };
      }
      if (body.operation === 'create_room') {
        ctx.rooms.teams.addConversation(body.targetId, { key, title: body.value });
        return { status: 'done', outcome: { result: 'Team conversation created' } };
      }
      if (body.operation === 'record_decision') {
        ctx.rooms.teams.addDecision(body.targetId, { key, text: body.value });
        return { status: 'done', outcome: { result: 'Team decision recorded' } };
      }
      if (body.operation === 'create_task') {
        const task = ctx.rooms.teams.createTask(body.targetId, { key, title: body.value });
        return { status: 'done', outcome: { taskId: task.id, result: 'Task created' } };
      }
      if (body.operation === 'send_message') {
        const sent = await sendManaged(ctx, body.targetId, { text: `${body.detail} ${body.value}`, idempotencyKey: key }, { messageOrigin: 'agent-review' });
        if (sent.delivery === 'failed' || sent.delivery === 'cancelled') return { status: 'refused', reason: sent.error ?? 'The message could not be sent.' };
        return { status: 'done', outcome: { actionId: sent.id, result: 'Message recorded', delivery: sent.delivery } };
      }
      ctx.rooms.teams.pauseWatcher(body.targetId, body.operation === 'pause_watcher');
      return { status: 'done', outcome: { result: body.operation === 'pause_watcher' ? 'Watcher paused' : 'Watcher resumed' } };
    },
  };
}
