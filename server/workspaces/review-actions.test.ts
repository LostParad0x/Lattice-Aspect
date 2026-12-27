import { describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../app.js';
import type { ComponentPress } from '../agents/managed/component-actions.js';
import type { ManagedSession } from '../../shared/unified.js';
import { appActionPort, placeAppAction } from './review-actions.js';
import { tmpDir } from '../__tests__/helpers.js';
import { readConfigFile, writeConfigValues } from '../config/file.js';
import { moduleStates } from '../../shared/modules.js';

function fixture() {
  const caller = { id: 'agent-one', projectId: 'own', title: 'Planner', provider: 'codex', config: { model: 'fixture' }, binding: {} } as ManagedSession;
  const team = { id: 'team', name: 'Test team', projectId: 'own' };
  const members = [{ id: 'p1', handle: 'one', sessionId: caller.id }];
  const addConversation = vi.fn(), addDecision = vi.fn(), addParticipant = vi.fn();
  const candidate = { id: 'agent-two', projectId: 'own', title: 'Writer', provider: 'codex', config: { model: 'fixture' }, binding: {}, configVersion: 1 } as ManagedSession;
  const conversations = [{ id: 'room', title: 'Planning' }];
  const createTask = vi.fn(() => ({ id: 'task' }));
  const placeComponent = vi.fn((input: { body: unknown }) => ({ id: 'card', body: input.body }));
  const note = { id: 'note-one', projectId: 'own', title: 'Results', body: 'Original', revision: 1 };
  const updateNote = vi.fn();
  const createTeam = vi.fn(() => ({ team: { id: 'new-team' } }));
  const ctx = { store: { state: { projects: [{ id: 'own', name: 'Project', rootPath: 'C:/fixture' }] } }, notes: {
    listNotes: ({ projectId }: { projectId: string }) => note.projectId === projectId ? [note] : [],
    getNote: () => note, updateNote,
  }, agents: { managed: { get: (id: string) => id === candidate.id ? candidate : caller, placeComponent } }, rooms: { teams: {
    list: () => [team], snapshot: () => ({ team, participants: members, conversations }), checkCreate: vi.fn(), create: createTeam, createTask, addConversation, addDecision, addParticipant,
  } } } as unknown as AppContext;
  const propose = (operation: 'create_task' | 'create_room' | 'record_decision' = 'create_task') => placeAppAction(ctx, caller, operation, team.id, 'Review trial results', { callId: 'call', actionId: 'turn' });
  const press = (action: string): ComponentPress => ({
    place: { door: false }, kept: () => undefined, action,
    record: { id: 'card', type: 'app-action', sessionId: caller.id, scope: { projectId: 'own' },
      origin: { kind: 'agent', sessionId: caller.id, tool: 'lattice_app' }, body: placeComponent.mock.calls[0]?.[0].body, interactions: [] },
  } as unknown as ComponentPress);
  return { caller, team, members, createTask, addConversation, addDecision, placeComponent, propose, press, port: appActionPort(ctx), ctx, note, updateNote, conversations, candidate, addParticipant, createTeam };
}
describe('owner-reviewed app operations', () => {
  it.each([
    ['remote', 'paired devices'], ['mcp-gateway', 'valid keys'], ['collaboration', 'invited peers'],
  ] as const)('discloses %s and applies only the permitted next-start preference on approval', async (id, disclosure) => {
    const f = fixture(), dataDir = tmpDir('aos-reviewed-module-');
    Object.assign(f.ctx, { config: { dataDir }, modules: { states: () => moduleStates({ [id]: false }), failure: () => undefined } });
    Object.assign(f.ctx.store, { appendEvent: vi.fn() });
    writeConfigValues(dataDir, [{ keys: ['modules'], value: { [id]: false } }]);
    const settings = () => readConfigFile(dataDir).config;
    const before = settings();
    placeAppAction(f.ctx, f.caller, 'enable_module', id, '', { callId: 'call', actionId: 'turn' });
    expect(f.placeComponent.mock.calls[0]?.[0].body).toMatchObject({ detail: expect.stringContaining(disclosure) });
    expect(f.placeComponent.mock.calls[0]?.[0].body).toMatchObject({ detail: expect.stringContaining('next start') });
    expect(settings()).toEqual(before);
    const press = f.press('approve');
    press.place.door = true;
    if (id !== 'collaboration') {
      expect((await f.port.precheck(press)).ok).toBe(false);
      await expect(f.port.run(press)).rejects.toThrow('only in Lattice Aspect on the PC');
      expect(settings()).toEqual(before);
      press.place.door = false;
    }
    expect((await f.port.precheck(press)).ok).toBe(true);
    expect(await f.port.run(press)).toMatchObject({ status: 'done' });
    expect(settings()).toEqual({ ...before, modules: { [id]: true } });
  });

  it('delivers the reviewed message under the proposing agent’s label and origin', async () => {
    const f = fixture(), send = vi.fn(async () => ({ id: 'message', delivery: 'acknowledged' }));
    Object.assign(f.ctx.agents.managed!, { send });
    Object.assign(f.ctx, { drafts: { get: () => undefined }, orchestration: { store: { state: { managed: { actions: [] } }, managedHistory: { action: () => undefined } } } });
    placeAppAction(f.ctx, f.caller, 'send_message', f.candidate.id, 'Review this note.', { callId: 'call', actionId: 'turn' });
    const label = '[Agent Planner (codex), via Lattice Aspect]';
    expect(f.placeComponent.mock.calls[0]?.[0].body).toMatchObject({ detail: label, value: 'Review this note.' });
    const press = f.press('approve');
    f.caller.title = 'Changed';
    expect((await f.port.precheck(press)).ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
    f.caller.title = 'Planner';
    expect(await f.port.run(press)).toMatchObject({ status: 'done' });
    expect(send).toHaveBeenCalledWith(f.candidate.id, { text: label + ' Review this note.', idempotencyKey: 'app-review:card' }, { messageOrigin: 'agent-review' });
  });
  it('creates a team with only the displayed conversation, project and objective on approval', async () => {
    const f = fixture();
    placeAppAction(f.ctx, f.caller, 'create_team', 'own', 'Planning\nReview the trial', { callId: 'call', actionId: 'turn' });
    expect(f.placeComponent.mock.calls[0]?.[0].body).toMatchObject({ detail: expect.stringContaining('Planner (codex, fixture)') });
    expect(f.createTeam).not.toHaveBeenCalled();
    expect(await f.port.run(f.press('approve'))).toMatchObject({ status: 'done', outcome: { teamId: 'new-team' } });
    expect(f.createTeam).toHaveBeenCalledWith({ idempotencyKey: 'app-review:card', name: 'Planning', objective: 'Review the trial', projectId: 'own', participants: [{ sessionId: f.caller.id }], conversationTitle: 'Team conversation' });
  });
  it('names the proposed teammate, rooms and history effect, and refuses a change to the room list or project', async () => {
    const f = fixture();
    placeAppAction(f.ctx, f.caller, 'add_teammate', f.team.id, f.candidate.id, { callId: 'call', actionId: 'turn' });
    const body = f.placeComponent.mock.calls[0]?.[0].body;
    expect(body).toMatchObject({ detail: expect.stringContaining('Writer (codex, fixture) to Planning') });
    expect(body).toMatchObject({ detail: expect.stringContaining('earlier room messages') });
    const press = f.press('approve');
    f.conversations.push({ id: 'other', title: 'Another room' });
    expect((await f.port.precheck(press)).ok).toBe(false);
    f.conversations.pop();
    f.candidate.projectId = 'elsewhere';
    expect((await f.port.precheck(press)).ok).toBe(false);
    f.candidate.projectId = 'own';
    expect(f.addParticipant).not.toHaveBeenCalled();
    expect((await f.port.run(press)).status).toBe('done');
    expect(f.addParticipant).toHaveBeenCalledWith(f.team.id, { sessionId: f.candidate.id, role: 'Teammate' });
  });
  it('appends exactly the reviewed paragraph and refuses changes after the note moves or is edited', async () => {
    const f = fixture();
    placeAppAction(f.ctx, f.caller, 'append_note', f.note.id, 'Approved paragraph', { callId: 'call', actionId: 'turn' });
    expect(f.updateNote).not.toHaveBeenCalled();
    const press = f.press('approve');
    f.note.revision = 2;
    expect((await f.port.precheck(press)).ok).toBe(false);
    f.note.revision = 1;
    f.note.projectId = 'other';
    expect((await f.port.precheck(press)).ok).toBe(false);
    f.note.projectId = 'own';
    expect((await f.port.run(press)).status).toBe('done');
    expect(f.updateNote).toHaveBeenCalledWith(f.note.id, { baseRevision: 1, body: 'Original\n\nApproved paragraph' });
  });
  it('placing a card changes nothing, and the approved stored task uses the service’s retry key', async () => {
    const f = fixture();
    expect(f.propose()).toContain('Review card');
    expect(f.createTask).not.toHaveBeenCalled();
    const press = f.press('approve');
    expect(await f.port.precheck(press)).toEqual({ ok: true });
    expect((await f.port.run(press)).status).toBe('done');
    expect(f.createTask).toHaveBeenCalledWith('team', { key: 'app-review:card', title: 'Review trial results' });
  });
  it('decline does no work and the remote door cannot approve', async () => {
    const f = fixture(); f.propose();
    const yes = f.press('approve'); yes.place.door = true;
    expect((await f.port.precheck(yes)).ok).toBe(false);
    expect(await f.port.run(f.press('decline'))).toMatchObject({ status: 'done', outcome: { result: 'Declined' } });
    expect(f.createTask).not.toHaveBeenCalled();
  });
  it('shows room membership before approval and refuses a changed participant list', async () => {
    const f = fixture(); f.propose('create_room');
    expect(f.placeComponent.mock.calls[0]?.[0].body).toMatchObject({ detail: expect.stringContaining('@one') });
    f.members.push({ id: 'p2', handle: 'two', sessionId: 'two' });
    expect((await f.port.precheck(f.press('approve'))).ok).toBe(false);
    expect(f.addConversation).not.toHaveBeenCalled();
    f.members.pop();
    expect((await f.port.run(f.press('approve'))).status).toBe('done');
    expect(f.addConversation).toHaveBeenCalledWith('team', { key: 'app-review:card', title: 'Review trial results' });
  });
  it('records the exact decision in the selected team on approval', async () => {
    const f = fixture(); f.propose('record_decision');
    expect(f.addDecision).not.toHaveBeenCalled();
    expect((await f.port.run(f.press('approve'))).status).toBe('done');
    expect(f.addDecision).toHaveBeenCalledWith('team', { key: 'app-review:card', text: 'Review trial results' });
  });
  it('renaming the team, changing project or losing membership invalidates approval', async () => {
    const f = fixture(); f.propose();
    f.team.name = 'Changed';
    expect((await f.port.precheck(f.press('approve'))).ok).toBe(false);
    f.team.name = 'Test team'; f.team.projectId = 'different';
    expect((await f.port.precheck(f.press('approve'))).ok).toBe(false);
    f.team.projectId = 'own'; f.members.splice(0);
    expect(() => f.propose()).toThrow('member');
    expect((await f.port.precheck(f.press('approve'))).ok).toBe(false);
    expect(f.createTask).not.toHaveBeenCalled();
  });
});
