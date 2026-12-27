import type { ComponentActionResult } from '../agents/managed/component-actions.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AppContext } from '../app.js';
import type { ManagedSession } from '../../shared/unified.js';
import type { AgentSummary } from '../../shared/types.js';
import { APP_ACTION_TYPE, type AppActionBody } from '../../shared/components-app-action.js';
import { starter, type FolderState } from '../../shared/starters.js';
import { coded } from '../lib/http.js';
import { isInside } from '../lib/paths.js';
import { localManagedPath, protectedManagedSpelling, supportedManagedPath } from '../agents/managed/path-policy.js';
import { folderState, createStarter, oneAtATime } from '../starters/routes.js';
import { recordText } from '../agents/managed/record-text.js';
import { pickerChild } from '../setup/picker.js';
import { mayReadNative, projectConversation, sameSessionSend } from './conversations.js';

const stale = () => coded('The conversation, folder or proposal changed. Review a new card.', 'STALE');
const digest = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

function nativeBody(ctx: AppContext, caller: ManagedSession, target: AgentSummary, value: string, livePeer: (id: string) => string | undefined): AppActionBody {
  if (!mayReadNative(ctx, caller, target)) throw stale();
  if (recordText(value) !== value) throw coded('This message contains text that cannot be shown exactly on a review card.', 'BAD_REQUEST');
  if (!value.trim()) throw coded('Include the exact message to send.', 'BAD_REQUEST');
  const route = sameSessionSend(target);
  if (!route || route.mode === 'fork') throw coded(target.sendBlockedReason || 'This native session is read-only.', 'UNAVAILABLE');
  const isRelay = target.provider === 'claude' && route.mode === 'queue';
  const epoch = isRelay ? livePeer(target.sessionId) : undefined;
  if (isRelay && !epoch) throw coded('The Claude session has no live relay address now.', 'UNAVAILABLE');
  const name = recordText(caller.title).replace(/[\r\n[\]]/g, ' ').trim() || 'Unnamed agent';
  const label = recordText('[Agent ' + name + ' (' + caller.provider + '), via Lattice Aspect]');
  const targetName = recordText(recordText(target.title).slice(0, 180) + ' (' + target.provider + ')');
  const nativeCli = target.nativeResume;
  const detail = route.label + '. ' + (nativeCli ? nativeCli.detail : route.mode === 'continue' ? 'Resumes this session with read-only permissions.' : 'Runs with the receiving session’s own permissions.' + (target.provider === 'claude' ? ' Uses one additional Claude relay turn.' : ''));
  const card = { operation: 'native_message' as const, targetId: target.key, targetName, value, mode: route.mode, label, detail };
  return { ...card, fingerprint: digest(caller.id, caller.projectId, card, target.sessionId, target.projectId, target.cwd, target.origin, target.app?.sessionId, target.permissionMode, target.sandbox, target.approval, epoch, ...(nativeCli ? [nativeCli.route, nativeCli.binding] : [])) };
}
export async function nativeMessage(ctx: AppContext, caller: ManagedSession, id: string, value: string) {
  return nativeBody(ctx, caller, await projectConversation(ctx, caller, id), value, sessionId => ctx.agents.peerEpoch(sessionId));
}

function insideProjectRoots(ctx: AppContext, folder: string) {
  if (!supportedManagedPath(folder) || !path.isAbsolute(folder) || protectedManagedSpelling(folder)) return false;
  return ctx.config.roots.some(root => {
    if (!isInside(root, folder)) return false;
    const realRoot = localManagedPath(root);
    const real = realRoot && localManagedPath(folder, true, 0, root);
    return !!realRoot && !!real && isInside(realRoot, real) && !protectedManagedSpelling(real);
  });
}

function folderIdentity(folder: string): string[] {
  let existing = folder;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const stat = fs.statSync(existing, { bigint: true });
  return [existing, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
}

function projectBody(caller: ManagedSession, name: string, id: string, source: NonNullable<AppActionBody['folderSource']>, folder: string, state?: FolderState): AppActionBody {
  const shape = starter(id);
  if (!shape || !name.trim() || name.length > 120) throw coded('Choose a listed starter and a project name of 1 to 120 characters.', 'BAD_REQUEST');
  if (state?.state === 'refused') throw coded(state.reason, 'BAD_REQUEST');
  const writes = !state ? 'Choose a folder with Browse to see what will be written.' : state.project ? 'Already registered as “' + state.project.name + '”. Choose another folder for a new project.'
    : (state.state === 'missing' ? 'Creates this folder. ' : '') + (shape.folder === 'new' && state.state !== 'files' ? 'Writes README.md. ' : 'Preserves the existing folder contents. ') + 'Registers this folder as a project.';
  const card = { operation: 'new_project' as const, targetId: id, targetName: name, detail: shape.name + '. ' + writes + ' No team or agent is created.', value: folder, folderSource: source };
  return { ...card, fingerprint: digest(caller.id, caller.projectId, card, state && [state.state, state.path, state.project?.id, folderIdentity(state.path)]) };
}
export async function projectProposal(ctx: AppContext, caller: ManagedSession, name: string, id: string, folder: string, source: NonNullable<AppActionBody['folderSource']>) {
  const shape = starter(id);
  if (!shape || caller.archivedAt) throw coded('Choose an active conversation and a listed starter.', 'BAD_REQUEST');
  if (source === 'choose') return projectBody(caller, name, id, source, '');
  if (source === 'roots' && !insideProjectRoots(ctx, folder)) throw coded('Propose a folder inside the project roots, or omit the folder so the person can Browse.', 'FORBIDDEN');
  if (source === 'picker-child' && pickerChild(ctx.config, path.dirname(folder), path.basename(folder)) !== folder) throw stale();
  const state = await folderState(ctx, shape, folder);
  if (state.state === 'refused') throw coded(state.reason, 'BAD_REQUEST');
  if (source === 'owner' && state.state === 'missing') throw coded('Select an existing folder or use New folder here.', 'BAD_REQUEST');
  if (source === 'picker-child' && (state.state !== 'missing' || state.path !== folder)) throw stale();
  if (source === 'roots' && !insideProjectRoots(ctx, state.path)) throw stale();
  if (state.project) throw coded('This folder is already registered as a project. Choose another folder.', 'CONFLICT');
  return projectBody(caller, name, id, source, state.path, state);
}

export function storeReview(ctx: AppContext, caller: ManagedSession, body: AppActionBody, turn: { actionId: string; callId: string; nativeTurnId?: string }) {
  const managed = ctx.agents.managed!;
  const current = managed.get(caller.id);
  if (current.archivedAt || current.projectId !== caller.projectId) throw stale();
  const card = managed.placeComponent({ sessionId: caller.id, type: APP_ACTION_TYPE, body, turn: { ...turn, tool: 'lattice_app' } });
  return 'Review card ' + card.id + ' is in this conversation. The person can approve or decline it. Nothing has run.';
}

export async function executeSittingAction(ctx: AppContext, sessionId: string, body: AppActionBody, key: string): Promise<ComponentActionResult> {
  const caller = () => ctx.agents.managed!.get(sessionId);
  if (body.operation === 'native_message') {
    const target = await projectConversation(ctx, caller(), body.targetId);
    function check(a: AgentSummary, epoch?: string) {
      if (a.key !== body.targetId || nativeBody(ctx, caller(), a, body.value, () => epoch).fingerprint !== body.fingerprint) throw stale();
    }
    check(target, target.provider === 'claude' && body.mode === 'queue' ? ctx.agents.peerEpoch(target.sessionId) : undefined);
    const turn = await ctx.agents.deliver(target.provider, target.sessionId, { mode: body.mode!, permission: 'read-only', confirmed: true, text: body.value },
      { provenance: { kind: 'reviewed-agent', label: body.label! }, reviewTarget: check, fresh: true });
    if (target.nativeResume) {
      const delivery = turn.transport;
      if (delivery?.outcome === 'acknowledged') return { status: 'done', outcome: { result: delivery.detail ?? 'Delivered.', turnId: turn.id } };
      return { status: 'refused', reason: (delivery?.outcome === 'refused' ? 'Delivery failed. ' : 'Delivery held pending confirmation. ') + (delivery?.detail || 'Check the original conversation before trying again.') };
    }
    if (turn.state === 'failed' || turn.state === 'stopped' || turn.transport?.outcome === 'refused') return { status: 'refused', reason: 'Native submission failed or stopped. Check the receiving conversation before trying again.' };
    return { status: 'done' as const, outcome: { result: 'Submission started. Check ' + body.targetName + ' for delivery.', turnId: turn.id } };
  }
  const source = body.folderSource;
  const shape = starter(body.targetId);
  if (!shape || !source || source === 'choose') throw coded('Choose and review a folder first.', 'BAD_REQUEST');
  const made = await oneAtATime(ctx, () => createStarter(ctx, { key, starter: shape.id, folder: body.value, name: body.targetName, members: [], trust: false }, state => {
    const current = caller();
    if (source === 'picker-child' && (state.state !== 'missing' || pickerChild(ctx.config, path.dirname(body.value), path.basename(body.value)) !== state.path)) throw stale();
    if (current.archivedAt || (source === 'roots' && !insideProjectRoots(ctx, state.path)) || projectBody(current, body.targetName, shape.id, source, body.value, state).fingerprint !== body.fingerprint) throw stale();
  }, source === 'picker-child'));
  return { status: 'done' as const, outcome: { result: 'Created ' + made.project.name, projectId: made.project.id } };
}
