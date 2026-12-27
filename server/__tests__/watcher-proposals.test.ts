import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { componentsApp } from './components-fixture.js';
import { call, ownerAct, waitFor } from './helpers.js';
import { MemoryProtector } from '../lib/dpapi.js';
import { WatcherService } from '../orchestration/watchers.js';
import { ACTION_BY_NAME } from '../voice/actions.js';
import { TOOL_GROUPS } from '../voice/talk/brain/tool-structure.js';
import { WATCHER_OPERATIONS, type WatcherOperation } from '../../shared/watcher-proposals.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function fixture() {
  const f = componentsApp(cleanup, { vault: false });
  const folder = path.join(f.root, 'fixture-project'); fs.mkdirSync(folder);
  f.ctx.store.state.projects.push({ id: 'watcher-proposals', name: 'Fixture project', rootPath: folder, archived: false } as never);
  const member = (title: string) => f.managed.create({ provider: 'claude', title, projectId: 'watcher-proposals', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const proposer = member('Proposer'), watcher = member('Lookout'), recipient = member('Recipient'), outsider = member('Outsider');
  const teams = f.ctx.rooms.teams;
  const created = teams.create({ projectId: 'watcher-proposals', name: 'Fixture team', objective: '', idempotencyKey: randomUUID(),
    participants: [{ sessionId: proposer.id, handle: 'proposer', role: 'Editor' }, { sessionId: watcher.id, handle: 'lookout', role: 'Reviewer' }, { sessionId: recipient.id, handle: 'recipient', role: 'Verifier' }] });
  const id = created.team.id, room = created.team.conversations[0]!;
  const pid = (handle: string) => created.participants.find(p => p.handle === handle)!.id;
  const tool = async (s = proposer) => {
    const turn = await f.start(s.id);
    const invoke = (action: string, payload?: unknown) => turn.spec.hostTools!.call('lattice_app', { action, target: id, ...(payload === undefined ? {} : { value: JSON.stringify(payload) }) },
      { callId: randomUUID(), nativeTurnId: turn.spec.actionId });
    const propose = async (action: WatcherOperation, payload?: unknown) => {
      const result = await invoke(action, payload);
      expect(result.success, result.text).toBe(true);
      const cardId = result.text.match(/Review card ([a-f0-9-]+)/)?.[1];
      expect(cardId).toBeDefined();
      const card = f.managed.component(s.id, cardId!);
      if (!card.drawable) throw Error('The fixture card is not drawable.');
      return card;
    };
    return { invoke, propose, finish: () => f.finish(s.id, turn) };
  };
  const approve = (card: Awaited<ReturnType<Awaited<ReturnType<typeof tool>>['propose']>>, authorised = true) =>
    call(f.app, 'POST', `/api/managed/sessions/${proposer.id}/components/${card.id}/act`, { rev: card.rev, interactionId: randomUUID(), action: 'approve' }, authorised ? ownerAct(f.ctx) : undefined);
  return { ...f, teams, id, room, pid, proposer, recipient, outsider, tool, approve };
}

it('reviews arming, a source change, and one literal cap-counted wake through the managed tool and owner endpoint', async () => {
  const f = fixture(), t = await f.tool();
  const arm = await t.propose('arm_watcher', { participant: '@lookout', judgement: false, caps: { wakesPerHour: 1 },
    sources: { needs: { on: true, roles: ['Verifier'] } } });
  expect(arm.text).toContain('Fixture team');
  expect(arm.text).toContain('@lookout');
  expect(arm.text).toContain('Verifier');
  expect(f.teams.watcherOf(f.id).watcher).toBeUndefined();
  expect((await f.approve(arm, false)).status).toBe(403);
  expect((await f.approve(arm)).json.interactions.at(-1)).toMatchObject({ status: 'done' });
  expect(f.teams.watcherOf(f.id).watcher).toMatchObject({ participantId: f.pid('lookout'), caps: { wakesPerHour: 1 } });
  const source = await t.propose('change_watcher_sources', { sources: { turns: { on: false }, needs: { roles: ['Editor'] } } });
  expect(source.text).toContain('@proposer');
  expect(f.teams.watcherOf(f.id).watcher?.sources.needs.roles).toEqual(['Verifier']);
  expect((await f.approve(source)).json.interactions.at(-1)).toMatchObject({ status: 'done' });
  expect(f.teams.watcherOf(f.id).watcher?.sources).toMatchObject({ turns: { on: false }, needs: { roles: ['Editor'] } });
  const wake = await t.propose('wake_watcher', { recipients: ['@recipient'], message: '@proposer Check the green fixture.' });
  expect(wake.text).toContain('@recipient');
  expect(wake.text).toContain('1 teammate wake');
  expect(f.ctx.rooms.snapshot(f.room).messages).toHaveLength(0);
  expect((await f.approve(wake)).json.interactions.at(-1)).toMatchObject({ status: 'done' });
  const view = f.ctx.rooms.snapshot(f.room);
  expect(view.messages).toEqual([expect.objectContaining({ sender: { id: 'watcher:' + f.pid('lookout'), name: '@lookout', platform: 'Watcher' },
    text: '[Watcher @lookout, from Lattice Aspect] @proposer Check the green fixture.', recipients: [f.pid('recipient')] })]);
  expect(view.deliveries).toEqual([expect.objectContaining({ participantId: f.pid('recipient'), choice: true })]);
  expect(f.teams.watcherOf(f.id).watcher?.sent).toEqual([expect.objectContaining({ wakes: 1 })]);
  const repeated = await f.approve(wake);
  expect(repeated.json.interactions).toHaveLength(1);
  expect(f.ctx.rooms.snapshot(f.room).messages).toHaveLength(1);
  expect(f.teams.watcherOf(f.id).watcher?.sent).toHaveLength(1);
  await t.finish();
  const next = await f.tool();
  const cap = await next.invoke('wake_watcher', { recipients: ['@recipient'], message: 'Again.' });
  expect(cap).toMatchObject({ success: false, text: expect.stringContaining('past its cap of 1') });
  await next.finish();
  const beforeDelivery = f.turns.calls.length;
  f.ctx.rooms.start(); cleanup.push(() => f.ctx.rooms.stop());
  const delivered = await waitFor(() => f.turns.calls.find(c => c.spec.osId === f.recipient.id), 10_000);
  expect(f.turns.calls.slice(beforeDelivery)).toEqual([delivered]);
  expect(delivered.spec.text).toContain('Check the green fixture.');
  await f.finish(f.recipient.id, delivered);
}, 45_000);

it('keeps an approved scope across an unrelated Watcher send and checks the current budget again on every press', async () => {
  const f = fixture(), t = await f.tool();
  f.teams.setWatcher(f.id, { participantId: f.pid('lookout'), caps: { wakesPerHour: 2 } });
  const first = await t.propose('wake_watcher', { recipients: ['recipient'], message: 'First reviewed message.' });
  const second = await t.propose('wake_watcher', { recipients: ['recipient'], message: 'Second reviewed message.' });
  const over = await t.propose('wake_watcher', { recipients: ['recipient'], message: 'Over the limit.' });
  expect((await f.approve(first)).json.interactions.at(-1)).toMatchObject({ status: 'done' });
  expect((await f.approve(second)).json.interactions?.at(-1)).toMatchObject({ status: 'done' });
  const refused = await f.approve(over);
  expect(refused.status).toBe(409);
  expect(refused.json.error).toMatch(/past its cap of 2 wake-ups an hour/);
  expect(f.ctx.rooms.snapshot(f.room).messages).toHaveLength(2);
  expect(f.teams.watcherOf(f.id).watcher?.sent).toHaveLength(2);
  await t.finish();
}, 45_000);

it('reports a cap reached after a wake was proposed without sending or consuming another wake', async () => {
  const f = fixture(), t = await f.tool();
  f.teams.setWatcher(f.id, { participantId: f.pid('lookout'), caps: { wakesPerHour: 1 } });
  const wake = await t.propose('wake_watcher', { recipients: ['recipient'], message: 'Do not deliver.' });
  const change = await t.propose('change_watcher_sources', { sources: { turns: { on: false } } });
  f.teams.noteWatcherSent(f.id, 1);
  const refused = await f.approve(wake);
  expect(refused.status).toBe(409);
  expect(refused.json.error).toMatch(/past its cap of 1 wake-ups an hour/);
  expect(f.ctx.rooms.snapshot(f.room).messages).toHaveLength(0);
  expect(f.teams.watcherOf(f.id).watcher?.sent).toHaveLength(1);
  expect((await f.approve(change)).json.interactions?.at(-1)).toMatchObject({ status: 'done' });
  expect(f.teams.watcherOf(f.id).watcher?.sources.turns.on).toBe(false);
  await t.finish();
}, 45_000);

it('OR-13 shows the saved limit when an automatic cap pause precedes a card press', async () => {
  const f = fixture(), t = await f.tool();
  f.teams.setWatcher(f.id, { participantId: f.pid('lookout'), caps: { messagesPerHour: 2 } });
  const wake = await t.propose('wake_watcher', { recipients: ['recipient'], message: 'Held while paused.' });
  f.teams.noteWatcherSent(f.id, 1);
  f.teams.noteWatcherSent(f.id, 1);
  f.teams.pauseWatcher(f.id, true, 'cap', 'it reached its cap of 2 messages an hour. Resume it in Watcher settings.');
  const refused = await f.approve(wake);
  expect(refused.status).toBe(409);
  expect(refused.json.error).toMatch(/cap of 2 messages an hour/i);
  expect(f.ctx.rooms.snapshot(f.room).messages).toHaveLength(0);
  expect(f.teams.watcherOf(f.id).watcher?.sent).toHaveLength(2);
  await t.finish();
}, 45_000);

it('binds the roster and Watcher state and keeps a nonmember from placing a card', async () => {
  const f = fixture(), other = await f.tool(f.outsider);
  expect(await other.invoke('arm_watcher')).toMatchObject({ success: false, text: expect.stringContaining('not a member') });
  await other.finish();
  const t = await f.tool(), initial = await t.propose('arm_watcher');
  expect(initial.text).toContain('Create @watcher');
  f.teams.updateParticipant(f.id, f.pid('recipient'), { role: 'New role' });
  expect((await f.approve(initial)).json).toMatchObject({ error: expect.stringMatching(/changed.*new card/i) });
  expect(f.teams.watcherOf(f.id).watcher).toBeUndefined();
  f.teams.setWatcher(f.id, { participantId: f.pid('lookout') });
  const stale = await t.propose('wake_watcher', { recipients: ['recipient'], message: 'Fixture should not leave.' });
  f.teams.pauseWatcher(f.id, true);
  expect((await f.approve(stale)).json).toMatchObject({ error: expect.stringMatching(/changed.*new card/i) });
  expect(f.ctx.rooms.snapshot(f.room).messages).toHaveLength(0);
  await t.finish();
}, 45_000);

it('AOS-113 shows the webhook secret once to the original approving PC and never to the agent or a replay', async () => {
  const f = fixture();
  f.ctx.watchers?.stop();
  const protector = new MemoryProtector();
  const protectedValue = vi.spyOn(protector, 'protect');
  const service = new WatcherService({ rooms: f.ctx.rooms, outside: { dataDir: path.join(f.root, 'private-webhook'), protector, connections: () => [] } });
  f.ctx.watchers = service; cleanup.push(() => service.stop()); service.start();
  f.teams.setWatcher(f.id, { participantId: f.pid('lookout') });
  const t = await f.tool();
  const card = await t.propose('change_watcher_sources', { outside: { source: 'webhook', action: 'arm', roles: ['Verifier'] } });
  const url = `/api/managed/sessions/${f.proposer.id}/components/${card.id}/act?webhookReceipt=once`;
  const input = { rev: card.rev, interactionId: randomUUID(), action: 'approve' };
  expect((await call(f.app, 'POST', url, input)).status).toBe(403);
  await expect(f.managed.actComponent(f.proposer.id, card.id, input, { door: true })).rejects.toThrow();
  expect(protectedValue).not.toHaveBeenCalled();
  const { json } = await call(f.app, 'POST', url, input, ownerAct(f.ctx));
  const secret = protectedValue.mock.calls[0]![0];
  expect(secret).toMatch(/^[a-f0-9]{64}$/);
  expect(json.webhookSecret === secret).toBe(true);
  expect(json.view.interactions.at(-1)).toMatchObject({ status: 'done' });
  const again = await call(f.app, 'POST', url, input, ownerAct(f.ctx));
  expect(again.status).toBe(200);
  expect(again.json.view.interactions.at(-1)).toMatchObject({ status: 'done' });
  expect(again.json).not.toHaveProperty('webhookSecret');
  expect(protectedValue).toHaveBeenCalledTimes(1);
  const saved = f.managed.component(f.proposer.id, card.id);
  const status = await t.invoke('watcher_status');
  expect(JSON.stringify([saved, json.view, status, again.json]).includes(secret)).toBe(false);
  await t.finish();
}, 45_000);

it('reviews both outside sources, keeps secrets private, and binds edits to the configuration', async () => {
  const f = fixture();
  f.ctx.watchers?.stop();
  const protector = new MemoryProtector(), protectedValues: string[] = [], protect = protector.protect.bind(protector);
  vi.spyOn(protector, 'protect').mockImplementation(value => { protectedValues.push(value); return protect(value); });
  const mcp = vi.fn(async ({ signal, ready }: Parameters<NonNullable<NonNullable<ConstructorParameters<typeof WatcherService>[0]['outside']>['runMcp']>>[0]) => {
    ready(); await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  });
  const service = new WatcherService({ rooms: f.ctx.rooms, outside: { dataDir: path.join(f.root, 'watcher-fixture'), protector,
    connections: () => [{ id: 'fixture', name: 'CI service', url: 'https://example.test/mcp' }], runMcp: mcp } });
  f.ctx.watchers = service; cleanup.push(() => service.stop()); service.start();
  f.teams.setWatcher(f.id, { participantId: f.pid('lookout') });
  const t = await f.tool();
  const webhook = await t.propose('change_watcher_sources', { outside: { source: 'webhook', action: 'arm', roles: ['Verifier'] } });
  expect(webhook.text).toContain('Replace webhook secret');
  expect(service.outside!.status(f.id, 'webhook').state).toBe('off');
  expect(protectedValues).toEqual([]);
  const done = await f.approve(webhook);
  expect(done.json.interactions.at(-1)).toMatchObject({ status: 'done' });
  const secret = protectedValues[0]!;
  expect(secret).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(done.json)).not.toContain(secret);
  expect(JSON.stringify(f.managed.component(f.proposer.id, webhook.id))).not.toContain(secret);
  const status = await t.invoke('watcher_status');
  expect(status.text).not.toContain(secret);
  const connection = service.outside!.choices(f.id)[0]!.id;
  const resource = 'fixture://ci/update';
  const subscription = await t.propose('change_watcher_sources', { outside: { source: 'mcp', action: 'arm', roles: ['Editor'], connection, resource } });
  expect(subscription.text).toContain('CI service at https://example.test');
  expect(subscription.text).toContain(resource);
  expect(mcp).not.toHaveBeenCalled();
  expect((await f.approve(subscription)).json.interactions.at(-1)).toMatchObject({ status: 'done' });
  await waitFor(() => service.outside!.status(f.id, 'mcp').state === 'armed' || undefined);
  expect(mcp.mock.calls[0]?.[0].resource).toBe(resource);
  const change = await t.propose('change_watcher_sources', { outside: { source: 'webhook', action: 'edit', roles: ['Editor'] } });
  expect((await f.approve(change)).json.interactions.at(-1)).toMatchObject({ status: 'done' });
  expect(service.outside!.status(f.id, 'webhook')).toMatchObject({ state: 'armed', roles: ['editor'] });
  expect(protectedValues).toHaveLength(1);
  await t.finish();
  const next = await f.tool();
  const stale = await next.propose('change_watcher_sources', { outside: { source: 'mcp', action: 'stop' } });
  await service.outside!.change(f.id, { source: 'mcp', action: 'edit', roles: ['Verifier'], confirmed: true });
  expect((await f.approve(stale)).json).toMatchObject({ error: expect.stringMatching(/changed.*new card/i) });
  const off = await next.propose('change_watcher_sources', { outside: { source: 'mcp', action: 'stop' } });
  expect((await f.approve(off)).json.interactions.at(-1)).toMatchObject({ status: 'done' });
  expect(service.outside!.status(f.id, 'mcp').state).toBe('off');
  await next.finish();
}, 45_000);

it('refuses a webhook press visibly if the roster changes while the secret is being saved', async () => {
  const f = fixture();
  f.ctx.watchers?.stop();
  const protector = new MemoryProtector(), protect = protector.protect.bind(protector);
  let release!: () => void, saving!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { saving = resolve; });
  vi.spyOn(protector, 'protect').mockImplementation(async secret => { saving(); await held; return protect(secret); });
  const service = new WatcherService({ rooms: f.ctx.rooms, outside: { dataDir: path.join(f.root, 'outside-fixture'), protector, connections: () => [] } });
  f.ctx.watchers = service; cleanup.push(() => service.stop()); service.start();
  f.teams.setWatcher(f.id, { participantId: f.pid('lookout') });
  const t = await f.tool();
  const card = await t.propose('change_watcher_sources', { outside: { source: 'webhook', action: 'arm', roles: ['Verifier'] } });
  const pressing = f.approve(card);
  try {
    await started;
    f.teams.updateParticipant(f.id, f.pid('recipient'), { role: 'New role' });
  } finally { release(); }
  const result = await pressing;
  expect(result.json.interactions.at(-1)).toMatchObject({ status: 'refused', reason: expect.stringMatching(/changed.*new card/i) });
  expect(service.outside!.status(f.id, 'webhook').state).toBe('off');
  await t.finish();
}, 45_000);

it('offers all three voice proposals through screen confirmation with the same stale checks', async () => {
  const f = fixture(), env = { ctx: f.ctx, ui: {}, navigate: async () => ({ ok: true }), callUsage: () => ({}) };
  expect(TOOL_GROUPS.watchers.actions).toEqual(expect.arrayContaining([...WATCHER_OPERATIONS]));
  const guide = await ACTION_BY_NAME.get('get_watcher')!.run(env, { team: 'Fixture team' } as never);
  expect(guide).toMatchObject({ data: { watcher: 'none', proposals: {
    arm_watcher: expect.stringContaining('caps'), change_watcher_sources: expect.stringContaining('MCP'), wake_watcher: expect.stringContaining('recipients'),
  } } });
  const actions = WATCHER_OPERATIONS.map(name => ACTION_BY_NAME.get(name)!);
  expect(actions.map(a => a.risk)).toEqual(['sensitive', 'sensitive', 'sensitive']);
  const set = await actions[0]!.run(env, { team: 'Fixture team', value: JSON.stringify({ participant: 'lookout' }) } as never);
  expect(set).toMatchObject({ kind: 'prepared', risk: 'sensitive', summary: expect.stringContaining('@lookout') });
  expect(f.teams.watcherOf(f.id).watcher).toBeUndefined();
  if (!('kind' in set)) throw Error('Missing voice review');
  expect(await set.execute('voice-fixture-arm')).toMatchObject({ status: 'done' });
  const message = 'Sample.\n  Keep this indentation.';
  const wake = await actions[2]!.run(env, { team: 'Fixture team', value: JSON.stringify({ recipients: ['recipient'], message }) } as never);
  if (!('kind' in wake)) throw Error('Missing voice review');
  expect(wake.summary).toContain(message);
  f.teams.updateParticipant(f.id, f.pid('recipient'), { role: 'New role' });
  await expect(wake.execute('voice-fixture-wake')).rejects.toThrow(/changed.*new card/i);
  expect(f.ctx.rooms.snapshot(f.room).messages).toHaveLength(0);
});
