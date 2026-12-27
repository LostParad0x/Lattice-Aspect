import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import type { AppContext } from '../app.js';
import type { AgentSummary, AgentTurn } from '../../shared/types.js';
import type { ManagedSession } from '../../shared/unified.js';
import type { ComponentPress } from '../agents/managed/component-actions.js';
import type { AppActionBody } from '../../shared/components-app-action.js';
import { workspaceAgentTool } from './agent-tools.js';
import { hostTools } from '../agents/managed/host-tools.js';
import { appActionPort } from './review-actions.js';
import { deliveredText } from '../agents/relay-note.js';
import { projectProposal, executeSittingAction } from './sitting-actions.js';
import { componentsApp } from '../__tests__/components-fixture.js';
import { call as apiCall, ownerAct, testApp, tmpDir } from '../__tests__/helpers.js';

const caller = { id: 'caller', title: 'Planner', projectId: 'own', provider: 'local' } as ManagedSession;
const native = (provider: AgentSummary['provider'], projectId = 'own') => ({ provider, key: provider + ':thread', sessionId: 'thread', title: 'My thread', projectId,
  origin: 'cli', send: ['claude', 'codex'].includes(provider) ? [{ mode: 'queue', label: 'Queue', permissions: [] }] : [], sendBlockedReason: 'Read only' }) as unknown as AgentSummary;
const press = (body: AppActionBody, door = false) => ({ action: 'approve', place: { door }, record: { id: '01234567', type: 'app-action', sessionId: caller.id, scope: { projectId: 'own' }, origin: { kind: 'agent', sessionId: caller.id, tool: 'lattice_app' }, body, interactions: [] } }) as unknown as ComponentPress;

function fixture() {
  const agents = ['claude', 'codex', 'cursor', 'antigravity', 'grok'].map(p => native(p as AgentSummary['provider']));
  agents.push({ ...native('local'), key: 'local:caller', managedId: caller.id, sessionId: caller.id }, { ...native('cursor', 'other'), key: 'cursor:foreign' });
  const transcript = vi.fn(() => ({ events: [{ role: 'assistant', kind: 'text', text: 'Fixture reply' }], end: 1 }));
  const placeComponent = vi.fn((_input: { body: AppActionBody }) => ({ id: 'review' }));
  const deliver = vi.fn(async () => ({ id: 'stand-in-turn' }));
  const peerEpoch = vi.fn(() => 'first-peer');
  const ctx = { agents: { list: async () => ({ agents }), managed: { get: () => caller, list: () => [caller], components: () => ({ components: [] }), placeComponent }, transcript, deliver, peerEpoch } } as unknown as AppContext;
  const tools = hostTools([workspaceAgentTool(ctx, caller, 'turn')]);
  let serial = 0;
  const call = (action: string, target?: string, value?: string) => tools.call('lattice_app', { action, target, value }, { callId: String(++serial) });
  return { agents, transcript, placeComponent, deliver, peerEpoch, ctx, call };
}
describe('agent access to listed conversations', () => {
  it('reads each project transcript through the page reader, including the managed fallback, and refuses a foreign target before reading', async () => {
    const f = fixture();
    expect((await f.call('list_conversations')).text).not.toContain('foreign');
    for (const a of f.agents.slice(0, 6).filter(a => a.provider !== 'cursor')) {
      expect((await f.call('read_conversation', a.managedId ?? a.key)).text).toContain('Fixture reply');
      expect(f.transcript).toHaveBeenLastCalledWith(a.provider, a.sessionId, {});
    }
    expect((await f.call('read_conversation', 'cursor:foreign')).success).toBe(false);
    expect(f.transcript).toHaveBeenCalledTimes(5);
  });
  it('submits the exact reviewed text with agent attribution only on the owner press and rechecks the destination', async () => {
    const f = fixture(), port = appActionPort(f.ctx);
    const message = '  First line\nSecond line  ';
    expect((await f.call('send_message', 'claude:thread', message)).success).toBe(true);
    const card = f.placeComponent.mock.calls[0]![0].body;
    expect(card).toMatchObject({ mode: 'queue', value: message, label: '[Agent Planner (local), via Lattice Aspect]' });
    expect(f.deliver).not.toHaveBeenCalled();
    expect((await port.precheck(press(card, true))).ok).toBe(false);
    f.peerEpoch.mockReturnValueOnce('replacement-peer');
    expect(await port.precheck(press(card))).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(f.deliver).not.toHaveBeenCalled();
    expect((await port.precheck(press(card))).ok).toBe(true);
    expect((await port.run(press(card))).status).toBe('done');
    expect(f.deliver).toHaveBeenCalledWith('claude', 'thread', expect.objectContaining({ mode: 'queue', text: message }), expect.objectContaining({ provenance: { kind: 'reviewed-agent', label: card.label } }));
    for (const route of ['queue', 'relay', 'continue'] as const) expect(deliveredText(route, { kind: 'reviewed-agent', label: card.label! }, message)).toBe(card.label + '\n\n' + message);
    f.agents[0]!.projectId = 'other';
    expect((await port.precheck(press(card))).ok).toBe(false);
    const codex = f.agents[1]!;
    codex.send = [{ mode: 'fork', label: 'Fork', detail: '', status: 'implemented-unverified', permissions: ['read-only'] }];
    expect((await f.call('send_message', codex.key, 'hello')).success).toBe(false);
    for (const id of ['cursor:thread', 'grok:thread', 'antigravity:thread', 'cursor:foreign']) expect((await f.call('send_message', id, 'hello')).success).toBe(false);
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });
});
describe('reviewed local project creation', () => {
  it('creates the described README on approval, rejects a changed preview and requires a person to choose outside the roots', async () => {
    const { ctx } = testApp();
    const root = tmpDir(), outside = tmpDir(), folder = path.join(root, 'draft');
    ctx.config.roots = [root];
    vi.spyOn(ctx.agents.managed!, 'get').mockReturnValue(caller);
    const card = await projectProposal(ctx, caller, 'Fixture', 'research', folder, 'roots');
    expect(card.detail).toContain('Writes README.md');
    expect(fs.existsSync(folder)).toBe(false);
    await expect(projectProposal(ctx, caller, 'Fixture', 'research', outside, 'roots')).rejects.toThrow('project roots');
    const pending = await projectProposal(ctx, caller, 'Fixture', 'research', '', 'choose');
    expect((await appActionPort(ctx).precheck(press(pending))).ok).toBe(false);
    fs.mkdirSync(folder);
    expect((await appActionPort(ctx).precheck(press(card))).ok).toBe(false);
    const fresh = await projectProposal(ctx, caller, 'Fixture', 'research', folder, 'roots');
    expect((await executeSittingAction(ctx, caller.id, fresh, '01234567')).status).toBe('done');
    expect(fs.readFileSync(path.join(folder, 'README.md'), 'utf8')).toContain('Fixture');
    expect(ctx.store.state.projects.some(p => p.rootPath === folder)).toBe(true);
    expect(await projectProposal(ctx, caller, 'Chosen', 'research', outside, 'owner')).toMatchObject({ value: outside, folderSource: 'owner' });
    expect(ctx.config.roots).not.toContain(outside);
  });
});

it('revises a project card only from the owner page and creates the chosen folder once across retries', async () => {
  const cleanup: Array<() => unknown> = [];
  const f = componentsApp(cleanup, { vault: false });
  try {
    const session = f.agent(), turn = await f.start(session.id);
    const result = await turn.spec.hostTools!.call('lattice_app', { action: 'propose_project', target: 'Field notes', value: 'writing' }, { callId: 'test-project-card' });
    expect(result.success, result.text).toBe(true);
    const id = result.text.split(' ')[2]!, url = '/api/managed/sessions/' + session.id + '/components/' + id + '/act';
    const owner = ownerAct(f.ctx), parent = tmpDir(), folder = path.join(parent, 'Field notes');
    f.config.roots.push(parent);
    const input = { sessionId: session.id, componentId: id, rev: 1, folder: parent, newFolder: 'Field notes' };
    const revise = '/api/setup/project-proposal-folder';
    expect((await apiCall(f.app, 'POST', revise, input)).status).toBe(403);
    expect((await apiCall(f.app, 'POST', revise, { ...input, folder: f.config.dataDir }, owner)).status).toBe(403);
    expect((await apiCall(f.app, 'POST', revise, { ...input, folder: '\\\\server\\share\\folder' }, owner)).status).toBe(403);
    const revised = await apiCall(f.app, 'POST', revise, input, owner);
    expect(revised).toMatchObject({ status: 200, json: { rev: 2, body: { folderSource: 'picker-child', value: folder } } });
    expect((await apiCall(f.app, 'POST', revise, input, owner)).status).not.toBe(200);
    const decision = { action: 'approve', rev: 2, interactionId: 'reviewed-project-press' };
    expect(fs.existsSync(folder)).toBe(false);
    const prevDataDir = f.config.dataDir;
    f.config.dataDir = parent;
    expect((await apiCall(f.app, 'POST', url, decision, owner)).status).toBe(403);
    expect(fs.existsSync(folder)).toBe(false);
    f.config.dataDir = prevDataDir;
    expect((await apiCall(f.app, 'POST', url, { ...decision, rev: 1 }, owner)).status).not.toBe(200);
    const first = await apiCall(f.app, 'POST', url, decision, owner);
    expect(first).toMatchObject({ status: 200, json: { interactions: [{ status: 'done' }] } });
    expect(await apiCall(f.app, 'POST', url, decision, owner)).toEqual(first);
    expect(fs.readdirSync(folder)).toEqual(['README.md']);
    expect(f.ctx.store.state.projects.filter(p => p.rootPath === folder)).toHaveLength(1);
    await f.finish(session.id, turn);
  } finally { for (const close of cleanup.reverse()) await close(); }
});

it('shares one owner-selected native session with an unassigned agent and requires a second card for delivery', async () => {
  const cleanup: Array<() => unknown> = [], f = componentsApp(cleanup, { vault: false });
  try {
    const session = f.agent(), owner = ownerAct(f.ctx), turn = await f.start(session.id);
    expect(session.projectId).toBeUndefined();
    const target = native('claude', 'outside'), other = native('codex', 'outside'), cursor = native('cursor', 'outside');
    vi.spyOn(f.ctx.agents, 'peerEpoch').mockReturnValue('open-peer');
    vi.spyOn(f.ctx.agents, 'list').mockResolvedValue({ agents: [target, other, cursor] } as Awaited<ReturnType<typeof f.ctx.agents.list>>);
    const transcript = vi.spyOn(f.ctx.agents, 'transcript').mockReturnValue({ events: [{ role: 'assistant', kind: 'text', text: 'A line from this session.' }], end: 1 } as ReturnType<typeof f.ctx.agents.transcript>);
    const send = vi.spyOn(f.ctx.agents, 'deliver').mockResolvedValue({ id: 'submitted' } as AgentTurn);
    let call = 0;
    const tool = (action: string, target?: string, value?: string) => turn.spec.hostTools!.call('lattice_app', { action, target, value }, { callId: 'outside-' + (++call) });
    const act = (id: string) => '/api/managed/sessions/' + session.id + '/components/' + id + '/act';
    const ask = await tool('request_conversation_access', 'My thread');
    expect(ask.success, ask.text).toBe(true);
    const id = ask.text.split(' ')[2]!, selection = { sessionId: session.id, componentId: id, rev: 1, target: target.key };
    const route = '/api/conversation-access/select';
    expect((await tool('read_conversation', target.key)).success).toBe(false);
    expect((await apiCall(f.app, 'POST', route, selection)).status).toBe(403);
    expect((await apiCall(f.app, 'POST', route, { ...selection, target: cursor.key }, owner)).status).not.toBe(200);
    const revised = await apiCall(f.app, 'POST', route, selection, owner);
    expect(revised).toMatchObject({ status: 200, json: { body: { targetId: target.key } } });
    expect((await tool('read_conversation', target.key)).success).toBe(false);
    expect(transcript).not.toHaveBeenCalled();
    const approved = await apiCall(f.app, 'POST', act(id), { action: 'approve', interactionId: 'grant-outside-read', rev: revised.json.rev }, owner);
    expect(approved).toMatchObject({ status: 200, json: { interactions: [{ status: 'done' }] } });
    expect((await tool('read_conversation', target.key)).text).toContain('A line from this session.');
    expect((await tool('read_conversation', other.key)).success).toBe(false);
    const msg = 'Outside-session test.', proposal = await tool('send_message', target.key, msg);
    expect(proposal.success, proposal.text).toBe(true);
    const cardId = proposal.text.split(' ')[2]!;
    expect(f.managed.component(session.id, cardId).body).toMatchObject({ operation: 'native_message', targetId: target.key, targetName: 'My thread (claude)', value: msg });
    expect(send).not.toHaveBeenCalled();
    await apiCall(f.app, 'POST', act(cardId), { action: 'approve', interactionId: 'send-outside-text', rev: 1 }, owner);
    expect(send).toHaveBeenCalledTimes(1);
    target.cwd = 'changed';
    expect((await tool('read_conversation', target.key)).success).toBe(false);
    await f.finish(session.id, turn);
  } finally { for (const close of cleanup.reverse()) await close(); }
});

it.each(['grok', 'antigravity'] as const)('shares one outside %s transcript without enabling a send', async provider => {
  const cleanup: Array<() => unknown> = [], f = componentsApp(cleanup, { vault: false });
  try {
    const session = f.agent(), owner = ownerAct(f.ctx), turn = await f.start(session.id);
    const target = { ...native(provider, 'outside'), sendBlockedReason: 'Reply in the original provider session.' };
    const other = { ...target, key: `${provider}:other`, sessionId: 'other' };
    vi.spyOn(f.ctx.agents, 'list').mockResolvedValue({ agents: [target, other] } as Awaited<ReturnType<typeof f.ctx.agents.list>>);
    const transcript = vi.spyOn(f.ctx.agents, 'transcript').mockReturnValue({ events: [{ role: 'assistant', kind: 'text', text: 'Fixture reply' }], end: 1 } as ReturnType<typeof f.ctx.agents.transcript>);
    const send = vi.spyOn(f.ctx.agents, 'deliver');
    let call = 0;
    const tool = (action: string, target?: string, value?: string) => turn.spec.hostTools!.call('lattice_app', { action, target, value }, { callId: 'native-read-only-' + (++call) });
    expect((await tool('list_conversations')).text).not.toContain(target.key);
    const ask = await tool('request_conversation_access', target.title);
    expect(ask.success, ask.text).toBe(true);
    const id = ask.text.split(' ')[2]!;
    const selected = await apiCall(f.app, 'POST', '/api/conversation-access/select', { sessionId: session.id, componentId: id, rev: 1, target: target.key }, owner);
    expect(selected).toMatchObject({ status: 200, json: { body: { targetId: target.key } } });
    expect((await tool('read_conversation', target.key)).success).toBe(false);
    expect(transcript).not.toHaveBeenCalled();
    const approved = await apiCall(f.app, 'POST', `/api/managed/sessions/${session.id}/components/${id}/act`, { action: 'approve', rev: selected.json.rev, interactionId: 'native-transcript-grant' }, owner);
    expect(approved).toMatchObject({ status: 200, json: { interactions: [{ status: 'done' }] } });
    expect((await tool('list_conversations')).text).toContain(target.key);
    expect((await tool('read_conversation', target.key)).text).toContain('Fixture reply');
    expect((await tool('read_conversation', other.key)).success).toBe(false);
    expect(transcript).toHaveBeenCalledExactlyOnceWith(provider, target.sessionId, {});
    expect(await tool('send_message', target.key, 'Exact text.')).toMatchObject({ success: false, text: expect.stringContaining(target.sendBlockedReason) });
    expect(f.managed.components(session.id).components.map(c => c.id)).toEqual([id]);
    expect(send).not.toHaveBeenCalled();
    await f.finish(session.id, turn);
  } finally { for (const close of cleanup.reverse()) await close(); }
});

it.each(['accepted', 'uncertain'] as const)('checks the stored native review and submits once after an %s delivery', async outcome => {
  const cleanup: Array<() => unknown> = [], f = componentsApp(cleanup, { vault: false });
  try {
    const owner = ownerAct(f.ctx);
    const project = await apiCall(f.app, 'POST', '/api/projects', { name: 'Native fixture', rootPath: tmpDir() }, owner);
    expect(project.status).toBeLessThan(300);
    const projectId = project.json.project?.id ?? project.json.id;
    const session = f.managed.create({ idempotencyKey: 'reviewed-native-session', provider: 'claude', title: 'Planner', projectId, config: { model: 'm', policy: 'review', trustRuntime: true } });
    const target = native('codex', projectId);
    vi.spyOn(f.ctx.agents, 'list').mockResolvedValue({ agents: [target] } as Awaited<ReturnType<typeof f.ctx.agents.list>>);
    const submit = vi.spyOn(f.ctx.agents, 'deliver').mockImplementation(async () => {
      if (outcome === 'uncertain') throw new Error('Submission receipt unavailable.');
      return { id: 'stand-in' } as AgentTurn;
    });
    const turn = await f.start(session.id), value = '  Two lines\nwith spacing.  ';
    const propose = await turn.spec.hostTools!.call('lattice_app', { action: 'send_message', target: target.key, value }, { callId: 'native-review' });
    expect(propose.success, propose.text).toBe(true);
    const id = propose.text.split(' ')[2]!, record = f.managed.component(session.id, id);
    if (!record.drawable) throw new Error('Expected an app-action card');
    const original = record.body as AppActionBody, label = '[Agent Planner (claude), via Lattice Aspect]';
    expect(original).toMatchObject({ value, label });
    const url = '/api/managed/sessions/' + session.id + '/components/' + id + '/act';
    const decision = { action: 'approve', interactionId: 'owner-native-press' };
    for (const change of [{ value: 'Different' }, { label: 'Different' }]) {
      const revised = f.managed.reviseComponent({ sessionId: session.id, componentId: id, body: { ...original, ...change } });
      const refused = await apiCall(f.app, 'POST', url, { ...decision, rev: revised.rev }, owner);
      expect(refused.json.code).toBe('STALE');
      expect(submit).not.toHaveBeenCalled();
    }
    const shown = f.managed.reviseComponent({ sessionId: session.id, componentId: id, body: original });
    const input = { ...decision, rev: shown.rev };
    const first = await apiCall(f.app, 'POST', url, input, owner);
    expect(first).toMatchObject({ status: 200, json: { interactions: [{ status: outcome === 'accepted' ? 'done' : 'refused' }] } });
    expect(await apiCall(f.app, 'POST', url, input, owner)).toEqual(first);
    await apiCall(f.app, 'POST', url, { ...input, interactionId: 'new-native-press' }, owner);
    await apiCall(f.app, 'POST', url, { ...input, rev: first.json.rev, interactionId: 'fresh-native-press' }, owner);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(target.provider, target.sessionId, expect.objectContaining({ text: value }), expect.objectContaining({ provenance: { kind: 'reviewed-agent', label } }));
    await f.finish(session.id, turn);
  } finally { for (const close of cleanup.reverse()) await close(); }
});
