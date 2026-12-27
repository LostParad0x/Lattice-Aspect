import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { call, testApp, tmpDir, waitFor, submitLikeARuntime } from './helpers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { NotificationCenter, connectNotifications, haltNotifies, turnNotifies, type NotificationSources } from '../notifications/center.js';
import { registerNotificationRoutes } from '../notifications/routes.js';
import { NotesStore, type TaskItem, type TaskList } from '../notes/store.js';
import { parseTarget } from '../../shared/notifications.js';
import type { AttentionItem } from '../../shared/orchestration.js';
import type { NetworkRequest } from '../../shared/network.js';

/**
 * Windows notifications and task reminders (2026-10-27; docs/NOTIFICATIONS.md): what the service announces, once each,
 * and keeps for the desktop app until it is handled.
 */

const T0 = Date.parse('2026-10-27T12:00:00.000Z');
const MIN = 60_000;

function rig(sources: Partial<NotificationSources> = {}, dir = tmpDir('aos-notify-')) {
  const clock = { t: T0 };
  const center = new NotificationCenter(dir, sources, { now: () => clock.t });
  return { center, clock, dir };
}

const attention = (key: string, extra: Partial<AttentionItem> = {}): AttentionItem => ({ key, kind: 'approval-needed', title: `Claude · Builder is waiting for ${key}`, why: 'The owned runtime is waiting for your decision.', evidence: [], confidence: 'observed', observedAt: new Date(T0).toISOString(), actions: [], agentKey: 'claude:aaaa', projectId: 'proj_1', ...extra });
const report = (items: AttentionItem[]) => async () => ({ checkedAt: new Date(T0).toISOString(), items, unread: [] });
const checklist = (items: Array<Partial<TaskItem> & { id: string; text: string }>, id = 'list_a'): TaskList => ({ id, title: 'Errands', projectId: null, workspaceId: null, items: items.map((i) => ({ done: false, createdAt: new Date(T0 - 60 * MIN).toISOString(), ...i })), createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), revision: 1 });
const titles = (c: NotificationCenter) => c.pending().items.map((n) => n.title);

describe('Needs you notifications', () => {
  it('learns what is already listed, then announces each new item once, never a marked or left-out one', async () => {
    const items = [attention('a')];
    const { center, clock } = rig({ attention: async () => report(items)() });
    await center.check(true);
    expect(center.pending().items, 'the first check only learns the list').toEqual([]);

    items.push(attention('b'), attention('c', { mark: { state: 'snoozed', at: new Date(T0).toISOString(), until: new Date(T0 + 60 * MIN).toISOString() } }), attention('d', { kind: 'suspected-stall' }), attention('e', { kind: 'disconnected' }));
    clock.t += 31_000;
    await center.check();
    const got = center.pending().items;
    expect(got.map((n) => n.title)).toEqual(['Claude · Builder is waiting for b']);
    expect(got[0]).toMatchObject({ kind: 'needs', body: 'The owned runtime is waiting for your decision.', target: { kind: 'agent', key: 'claude:aaaa', projectId: 'proj_1' } });

    clock.t += 31_000;
    await center.check();
    expect(titles(center), 'nothing is announced twice').toHaveLength(1);

    // the snooze ended: the item is open now and was never announced, so it is
    items[2] = attention('c');
    clock.t += 31_000;
    await center.check();
    expect(titles(center)).toEqual(['Claude · Builder is waiting for b', 'Claude · Builder is waiting for c']);
  });

  it('checks Needs you every 30 seconds, reminders on every tick', async () => {
    let calls = 0;
    const { center, clock } = rig({ attention: async () => (calls++, report([])()) });
    await center.check();
    clock.t += 15_000;
    await center.check();
    expect(calls).toBe(1);
    clock.t += 16_000;
    await center.check();
    expect(calls).toBe(2);
  });

  it('announces more than three new things as one', async () => {
    const items: AttentionItem[] = [];
    const { center, clock } = rig({ attention: async () => report(items)() });
    await center.check(true);
    items.push(attention('a'), attention('b'), attention('c'), attention('d'));
    clock.t += 31_000;
    await center.check();
    const got = center.pending().items;
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ kind: 'needs', title: '4 things need you', target: { kind: 'needs' } });
  });

  it('announces network and Orchestrator requests and pairing devices, with what a click opens', async () => {
    const network: NetworkRequest[] = [];
    const orch: Array<{ id: string; teamId: string; teamName: string; title: string }> = [];
    const pairings: Array<{ id: string; name: string; code: string; state: string }> = [];
    const { center, clock } = rig({ attention: report([]), networkRequests: () => network, orchestratorRequests: () => orch, pairings: () => pairings });
    await center.check(true);
    network.push({ id: 'nr1', sessionId: 'a'.repeat(32), provider: 'codex', reason: 'npm install needs the registry', host: 'registry.npmjs.org', via: 'tool', state: 'pending', createdAt: new Date(T0).toISOString() });
    orch.push({ id: 'or1', teamId: 'b'.repeat(32), teamName: 'Lodestone team', title: 'Allow a fourth teammate' });
    pairings.push({ id: 'rp1', name: 'Robin’s iPad', code: 'ABC-123', state: 'pending' }, { id: 'rp2', name: 'Old phone', code: 'XYZ-999', state: 'denied' });
    clock.t += 31_000;
    await center.check();
    expect(center.pending().items.map((n) => [n.title, n.target])).toEqual([
      ['Network requested for registry.npmjs.org', { kind: 'agent-context', sessionId: 'a'.repeat(32) }],
      ['Lodestone team: its Orchestrator asks you', { kind: 'team', teamId: 'b'.repeat(32) }],
      ['“Robin’s iPad” asks to pair', { kind: 'remote' }],
    ]);
    expect(JSON.stringify(center.pending().items), 'the pairing code stays off the lock screen').not.toContain('ABC-123');
  });

  it('redacts credentials in every notification before it is cut to length', async () => {
    const items: AttentionItem[] = [];
    const { center, clock } = rig({ attention: async () => report(items)() });
    await center.check(true);
    items.push(attention('k', { title: 'Claude · Builder stopped after printing AWS_SECRET_ACCESS_KEY=abcd1234efgh5678', why: `It printed GITHUB_TOKEN=ghp_${'x'.repeat(36)} and stopped.` }));
    clock.t += 31_000;
    await center.check();
    const [n] = center.pending().items;
    expect(n!.title).toContain('AWS_SECRET_ACCESS_KEY=[redacted]');
    expect(n!.body).toContain('GITHUB_TOKEN=[redacted]');
    expect(`${n!.title} ${n!.body}`).not.toMatch(/abcd1234|ghp_x/);
  });

  it('turned off, says nothing; turned back on, learns the list again instead of a burst', async () => {
    const items = [attention('a')];
    const { center, clock } = rig({ attention: async () => report(items)() });
    await center.check(true);
    center.update({ needs: false });
    items.push(attention('b'));
    clock.t += 31_000;
    await center.check();
    expect(center.pending().items).toEqual([]);
    center.update({ needs: true });
    clock.t += 31_000;
    await center.check();
    expect(center.pending().items, 'what came while it was off is learned, not announced').toEqual([]);
    items.push(attention('c'));
    clock.t += 31_000;
    await center.check();
    expect(titles(center)).toEqual(['Claude · Builder is waiting for c']);
  });

  it('leaves out only what a reply or failure notification already said, never an approval the agent now waits for', async () => {
    const items: AttentionItem[] = [];
    const { center, clock } = rig({ attention: async () => report(items)() });
    await center.check(true);
    center.turnEnded({ actionId: 'act1', agentKey: 'claude:aaaa', agentTitle: 'Builder', state: 'done', text: 'Done. Shall I also update the docs?' });
    center.turnEnded({ actionId: 'act2', agentKey: 'codex:cccc', agentTitle: 'Tester', state: 'failed', error: 'The provider refused the sign-in.' });
    // what the reply said (its question) and what the failure said (the sign-in) are left out; the rest is announced
    items.push(
      attention('q', { kind: 'question', title: 'Claude · Builder may be asking you something' }),
      attention('ok', { title: 'Claude · Builder is waiting for an approval' }),
      attention('auth', { kind: 'auth-failure', agentKey: 'codex:cccc', title: 'Codex · Tester: sign-in failed' }),
      attention('ask', { kind: 'question', agentKey: 'codex:cccc', title: 'Codex · Tester may be asking you something' }),
    );
    clock.t += 31_000;
    await center.check();
    expect(titles(center)).toEqual(['Builder replied', 'Tester: the reply failed', 'Claude · Builder is waiting for an approval', 'Codex · Tester may be asking you something']);
    // a failure after a reply was not said by the reply: it is announced too
    items.push(attention('stop', { kind: 'unexpected-stop', title: 'Claude · Builder: turn aborted' }));
    clock.t += 31_000;
    await center.check();
    expect(titles(center).at(-1)).toBe('Claude · Builder: turn aborted');
    // left out means said, not postponed: it does not come back once the two minutes are over
    clock.t += 3 * MIN;
    await center.check();
    expect(titles(center)).toHaveLength(5);
    // after the two minutes, a new question from the same agent is announced again
    items.push(attention('q2', { kind: 'question', title: 'Claude · Builder may be asking you something else' }));
    clock.t += 31_000;
    await center.check();
    expect(titles(center).at(-1)).toBe('Claude · Builder may be asking you something else');
  });
});

describe('replies and Team Runs', () => {
  it('announces a reply once, with its first words and secrets redacted, and a failed turn', () => {
    const { center } = rig();
    center.turnEnded({ actionId: 'act1', agentKey: 'claude:aaaa', agentTitle: 'Builder', state: 'done', text: 'All tests pass.\nSet AWS_SECRET_ACCESS_KEY=abcd1234efgh5678 in the env and rerun.' });
    center.turnEnded({ actionId: 'act1', agentKey: 'claude:aaaa', agentTitle: 'Builder', state: 'done', text: 'again' });
    center.turnEnded({ actionId: 'act2', agentKey: 'codex:bbbb', agentTitle: 'Reviewer', state: 'failed', error: 'The provider refused the sign-in.' });
    center.turnEnded({ actionId: 'act3', agentKey: 'codex:bbbb', agentTitle: 'Reviewer', state: 'stopped' });
    const got = center.pending().items;
    expect(got.map((n) => n.title)).toEqual(['Builder replied', 'Reviewer: the reply failed']);
    expect(got[0]!.body).toMatch(/^All tests pass\. Set AWS_SECRET_ACCESS_KEY=\[redacted\]/);
    expect(got[0]!.body).not.toContain('abcd1234');
    expect(got[0]!.target).toEqual({ kind: 'conversation', key: 'claude:aaaa' });
    expect(got[1]).toMatchObject({ kind: 'reply', body: 'The provider refused the sign-in.' });
  });

  it('names the teammate and opens its shared conversation', () => {
    const { center } = rig();
    center.turnEnded({ actionId: 'act1', agentKey: 'claude:aaaa', agentTitle: 'Builder', state: 'done', text: 'Done.', room: { id: 'c'.repeat(32), title: 'Lodestone team', handle: 'builder' } });
    expect(center.pending().items[0]).toMatchObject({ title: '@builder replied in Lodestone team', body: 'Done.', target: { kind: 'room', roomId: 'c'.repeat(32) } });
  });

  it('announces a Team Run that stopped by itself, not one Robin paused or stopped or a restart paused', () => {
    const { center } = rig();
    const run = { teamId: 'd'.repeat(32), teamName: 'Lodestone team', runId: 'run1' };
    center.runHalted({ ...run, state: 'finished', reason: 'Every task on the board is done.' });
    center.runHalted({ ...run, state: 'limit', reason: 'Used all 40 automated turns. Manual work continues; raise the limit to resume.' });
    center.runHalted({ ...run, mode: 'orchestrated', state: 'paused', reason: 'Nothing is running and the Orchestrator started no work after a reminder. It waits for you: resume the run, message it, or start tasks yourself.' });
    center.runHalted({ ...run, state: 'paused', reason: 'Paused by you. A turn already running finishes; nothing new starts until you resume.' });
    center.runHalted({ ...run, state: 'paused', reason: 'Lattice Aspect restarted. The Team Run is paused and nothing was resent; resume it when you are ready.' });
    center.runHalted({ ...run, state: 'stopped', reason: 'Stopped by you. Manual work continues.' });
    expect(center.pending().items.map((n) => [n.title, n.target.kind])).toEqual([
      ['Lodestone team: Team Run finished', 'team'],
      ['Lodestone team: Team Run reached a limit', 'team'],
      ['Lodestone team: Orchestration paused', 'team'],
    ]);
  });

  it('says nothing about replies and runs while they are turned off', () => {
    const { center } = rig();
    center.update({ replies: false });
    center.turnEnded({ actionId: 'act1', agentKey: 'claude:aaaa', agentTitle: 'Builder', state: 'done', text: 'Done.' });
    center.runHalted({ teamId: 'd'.repeat(32), teamName: 'T', runId: 'r', state: 'finished', reason: 'Every task on the board is done.' });
    expect(center.pending().items).toEqual([]);
  });

  it('counts only ordinary messages: never a Team Run turn, a handoff or an Orchestrator message', () => {
    expect(turnNotifies({ kind: 'send', key: 'room:abc' })).toBe(true);
    expect(turnNotifies({ kind: 'send', key: 'team-run:run1:t1:3', scope: { runId: 'run1' } })).toBe(false);
    expect(turnNotifies({ kind: 'send', key: 'dispatch:d1', dispatchId: 'd1' })).toBe(false);
    expect(turnNotifies({ kind: 'send', key: 'orch-msg:call1' })).toBe(false);
    expect(turnNotifies({ kind: 'answer', key: 'answer:r1' })).toBe(false);
    expect(haltNotifies('finished', 'x')).toBe(true);
    expect(haltNotifies('stopped', 'The team was archived.')).toBe(false);
  });

  it('is told by a real managed turn when it ends', async () => {
    /** A fixture runtime that acknowledges at once and finishes when the test says so. */
    class Finishing implements RuntimeAdapter {
      id = 'notify-test';
      finishes: Array<(r: Awaited<RuntimeHandle['done']>) => void> = [];
      models = async () => [{ id: 'fixture-model', label: 'Fixture model', efforts: ['high'], images: false }];
      start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
        let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
        const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
        this.finishes.push(finish);
        queueMicrotask(() => { sink.binding(spec.nativeId ?? `native-${spec.osId}`, { requested: spec.config.policy, version: 'notify-test/1', runtime: {}, enforcement: ['fixture only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' }); void submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => sink.acknowledged(`work-${spec.actionId}`)); });
        return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'fixture interrupt receipt'; }, close: async () => { finish({ state: 'unknown' }); } };
      }
    }
    const h = testApp();
    const dirs = Object.fromEntries(['claudeProjects', 'codexSessions', 'claudeApp', 'claudeSessions'].map((key) => { const dir = path.join(h.root, 'providers', key); fs.mkdirSync(dir, { recursive: true }); return [key, dir]; }));
    Object.assign(h.ctx.agents, { dirs, claudeLiveFn: async () => [] });
    const adapter = new Finishing();
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { claude: adapter, codex: adapter } });
    h.ctx.agents.managed = managed;
    try {
      const { center } = rig();
      connectNotifications(center, managed, { deliveryOf: () => undefined, runHalted: undefined });
      const s = managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Builder', config: { model: 'fixture-model', policy: 'review', trustRuntime: true } });
      const sent = await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Run the tests' });
      await waitFor(() => sent.delivery === 'acknowledged');
      expect(center.pending().items, 'nothing while it runs').toEqual([]);
      adapter.finishes[0]!({ state: 'finished' });
      await waitFor(() => center.pending().items.length > 0);
      expect(center.pending().items[0]).toMatchObject({ kind: 'reply', title: 'Builder replied', body: 'The reply is in its conversation.', target: { kind: 'conversation', key: s.key } });
    } finally {
      await managed.shutdown();
    }
  });

  it('connects managed turns: a room turn counts only when someone asked for it, and never a Team Run’s', () => {
    const { center } = rig();
    const managed: { turnEnded?: (s: any, a: any, t: any) => void } = {};
    const rooms = {
      deliveryOf: (actionId: string) => (actionId === 'auto' ? { roomId: 'e'.repeat(32), title: 'Team', handle: 'builder', automated: true, fromUser: false } : actionId === 'mine' ? { roomId: 'e'.repeat(32), title: 'Team', handle: 'builder', automated: false, fromUser: true } : actionId === 'system' ? { roomId: 'e'.repeat(32), title: 'Team', automated: false, fromUser: false } : undefined),
      runHalted: undefined as ((h: any) => void) | undefined,
    };
    connectNotifications(center, managed as never, rooms as never);
    const s = { key: 'claude:aaaa', title: 'Builder' };
    const turn = { state: 'done', resultText: 'Done.' };
    managed.turnEnded!(s, { id: 'auto', kind: 'send', key: 'k1' }, turn);
    managed.turnEnded!(s, { id: 'system', kind: 'send', key: 'k2' }, turn);
    managed.turnEnded!(s, { id: 'mine', kind: 'send', key: 'k3' }, turn);
    managed.turnEnded!(s, { id: 'solo', kind: 'send', key: 'k4' }, turn);
    managed.turnEnded!(s, { id: 'run', kind: 'send', key: 'k5', scope: { runId: 'r1' } }, turn);
    rooms.runHalted!({ teamId: 'd'.repeat(32), teamName: 'Team', runId: 'r1', state: 'finished', reason: 'Every task on the board is done.' });
    expect(center.pending().items.map((n) => [n.title, n.target.kind])).toEqual([['@builder replied in Team', 'room'], ['Builder replied', 'conversation'], ['Team: Team Run finished', 'team']]);
  });
});

describe('task reminders', () => {
  it('reminds once when the time comes, never for a done item, and says when a missed one was due', async () => {
    const lists = [checklist([{ id: 'i1', text: 'Order PLA filament', remindAt: new Date(T0 + 10 * MIN).toISOString() }, { id: 'i2', text: 'Already done', done: true, remindAt: new Date(T0 - MIN).toISOString() }, { id: 'i3', text: 'Call the printer shop', remindAt: new Date(T0 - 90 * MIN).toISOString() }])];
    const { center, clock } = rig({ lists: () => lists });
    await center.check();
    expect(center.pending().items.map((n) => [n.kind, n.title, n.body, n.target])).toEqual([['reminder', 'Call the printer shop', 'Errands · was due 90 min ago', { kind: 'tasks', listId: 'list_a' }]]);
    clock.t += 10 * MIN;
    await center.check();
    await center.check();
    expect(titles(center)).toEqual(['Call the printer shop', 'Order PLA filament']);
    expect(center.pending().items[1]!.body, 'on time, no "was due"').toBe('Errands');
  });

  it('reminds again when the reminder is moved to another time', async () => {
    const lists = [checklist([{ id: 'i1', text: 'Order PLA filament', remindAt: new Date(T0 - MIN).toISOString() }])];
    const { center, clock } = rig({ lists: () => lists });
    await center.check();
    lists[0]!.items[0]!.remindAt = new Date(T0 + 5 * MIN).toISOString();
    clock.t += 6 * MIN;
    await center.check();
    expect(titles(center)).toEqual(['Order PLA filament', 'Order PLA filament']);
  });

  it('lets reminders go while they are turned off, and gathers more than three into one', async () => {
    const due = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, text: `Item ${i}`, remindAt: new Date(T0 - MIN).toISOString() }));
    const off = rig({ lists: () => [checklist(due(2))] });
    off.center.update({ reminders: false });
    await off.center.check();
    off.center.update({ reminders: true });
    await off.center.check();
    expect(off.center.pending().items).toEqual([]);

    const many = rig({ lists: () => [checklist(due(5))] });
    await many.center.check();
    expect(many.center.pending().items.map((n) => [n.title, n.body])).toEqual([['5 reminders are due', 'Item 0 · Item 1 · Item 2']]);
  });
});

describe('what waits for the desktop app', () => {
  it('stays until handled, survives a restart, and expires when it is no longer news', async () => {
    const dir = tmpDir('aos-notify-');
    const lists = [checklist([{ id: 'i1', text: 'Order PLA filament', remindAt: new Date(T0 - MIN).toISOString() }])];
    const a = rig({ lists: () => lists }, dir);
    a.center.turnEnded({ actionId: 'act1', agentKey: 'claude:aaaa', agentTitle: 'Builder', state: 'done', text: 'Done.' });
    await a.center.check();
    const first = a.center.pending().items;
    expect(first.map((n) => n.kind)).toEqual(['reply', 'reminder']);
    expect(a.center.pending().items, 'collecting removes nothing').toHaveLength(2);
    expect(a.center.status()).toMatchObject({ waiting: 2, collectedAt: new Date(T0).toISOString() });

    const b = rig({ lists: () => lists }, dir);
    b.clock.t = T0 + 30 * MIN;
    await b.center.check();
    expect(b.center.pending().items.map((n) => n.id), 'kept across a restart, and the reminder is not repeated').toEqual(first.map((n) => n.id));
    expect(b.center.status().collectedAt).toBeDefined();
    b.clock.t = T0 + 61 * MIN;
    expect(b.center.pending().items.map((n) => n.kind), 'a reply is news for an hour, a reminder for days').toEqual(['reminder']);
    expect(b.center.handled([first[1]!.id, 'ntc_0000000000000000'])).toBe(1);
    expect(b.center.pending().items).toEqual([]);
    expect(b.center.test()).toMatchObject({ kind: 'test', target: { kind: 'app' } });
    b.clock.t += 3 * MIN;
    expect(b.center.pending().items, 'a test is gone after two minutes').toEqual([]);
  });

  it('stops at once as the service stops: a check still reading is dropped, and nothing more is checked', async () => {
    const gate: { open?: () => void } = {};
    let calls = 0;
    const items: AttentionItem[] = [];
    const { center, clock } = rig({ attention: async () => { calls++; if (calls > 1) await new Promise<void>((r) => (gate.open = r)); return report(items)(); } });
    await center.check(true);
    items.push(attention('b'));
    clock.t += 31_000;
    const reading = center.check();
    await center.stop();
    gate.open!();
    await reading;
    expect(center.pending().items, 'what the dropped check read is not announced').toEqual([]);
    await center.check(true);
    expect(calls, 'a stopped center checks nothing').toBe(2);
  });

  it('keeps the choices and starts with every kind on but not while in front', () => {
    const dir = tmpDir('aos-notify-');
    const a = rig({}, dir);
    // health (upgrade plan 1.7): the fourth kind, on like the others
    expect(a.center.settings()).toEqual({ needs: true, replies: true, reminders: true, health: true, whenFocused: false });
    a.center.update({ whenFocused: true, replies: false });
    expect(rig({}, dir).center.settings()).toEqual({ needs: true, replies: false, reminders: true, health: true, whenFocused: true });
    a.center.update({ health: false });
    expect(rig({}, dir).center.settings()).toEqual({ needs: true, replies: false, reminders: true, health: false, whenFocused: true });
    // a file from before health warnings has no choice for them: they are on
    const file = path.join(dir, 'notifications', 'state.json'), saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete saved.settings.health;
    fs.writeFileSync(file, JSON.stringify(saved));
    expect(rig({}, dir).center.settings().health).toBe(true);
    fs.writeFileSync(file, '{not json');
    expect(rig({}, dir).center.settings(), 'an unreadable file starts fresh').toEqual({ needs: true, replies: true, reminders: true, health: true, whenFocused: false });
  });

  it('accepts only targets the page can open', () => {
    expect(parseTarget({ kind: 'room', roomId: 'f'.repeat(32) })).toEqual({ kind: 'room', roomId: 'f'.repeat(32) });
    expect(parseTarget({ kind: 'room', roomId: '../x' })).toBeUndefined();
    expect(parseTarget({ kind: 'agent', key: 'claude:abc', projectId: 'proj_1', extra: 1 })).toEqual({ kind: 'agent', key: 'claude:abc', projectId: 'proj_1' });
    expect(parseTarget({ kind: 'agent', key: 'bad key with spaces' })).toBeUndefined();
    expect(parseTarget({ kind: 'url', url: 'https://example.com' })).toBeUndefined();
    expect(parseTarget(null)).toBeUndefined();
  });
});

describe('notification routes', () => {
  it('changes the choices, sends a test and lets the desktop app collect and handle it', async () => {
    const { app } = testApp();
    expect((await call(app, 'GET', '/api/notifications')).json).toMatchObject({ settings: { needs: true, replies: true, reminders: true, health: true, whenFocused: false }, waiting: 0 });
    expect((await call(app, 'PATCH', '/api/notifications/settings', { replies: false })).json).toEqual({ needs: true, replies: false, reminders: true, health: true, whenFocused: false });
    expect((await call(app, 'PATCH', '/api/notifications/settings', { health: false })).json).toEqual({ needs: true, replies: false, reminders: true, health: false, whenFocused: false });
    expect((await call(app, 'PATCH', '/api/notifications/settings', { sound: true })).status).toBe(400);
    expect((await call(app, 'PATCH', '/api/notifications/settings', { needs: 'yes' })).status).toBe(400);
    const sent = await call(app, 'POST', '/api/notifications/test', undefined, { origin: 'http://127.0.0.1:4871' });
    expect(sent.status).toBe(200);
    const pending = await call(app, 'GET', '/api/notifications/pending');
    expect(pending.json.items.map((n: { id: string }) => n.id)).toEqual([sent.json.notice.id]);
    expect(pending.json.whenFocused).toBe(false);
    expect((await call(app, 'POST', '/api/notifications/handled', { ids: ['not an id'] })).status).toBe(400);
    expect((await call(app, 'POST', '/api/notifications/handled', { ids: [sent.json.notice.id] }, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await call(app, 'POST', '/api/notifications/handled', { ids: [sent.json.notice.id] })).json).toEqual({ removed: 1 });
    expect((await call(app, 'GET', '/api/notifications')).json.waiting).toBe(0);
  });

  it('refuses collecting through the remote door: only the desktop app on the PC shows them', async () => {
    const { ctx } = testApp();
    const door = new Hono();
    door.use('*', async (c, next) => {
      c.set('listener', { door: true, origins: ['https://pc.example.ts.net'] });
      await next();
    });
    registerNotificationRoutes(door, ctx);
    expect((await door.request('http://pc.example.ts.net/notifications/pending')).status).toBe(403);
    expect((await door.request('http://pc.example.ts.net/notifications/handled', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: [] }) })).status).toBe(403);
    expect((await door.request('http://pc.example.ts.net/notifications')).status).toBe(200);
  });

  it('keeps a checklist item’s reminder unless it is cleared, and refuses one that is not a time', async () => {
    const { app } = testApp();
    const at = '2026-11-02T14:30:00.000Z';
    const made = await call(app, 'POST', '/api/tasks', { title: 'Errands', items: [{ text: 'Order PLA filament', remindAt: at }] });
    expect(made.status).toBe(200);
    const item = made.json.items[0];
    expect(item.remindAt).toBe(at);
    // a page from before reminders leaves the field out: the reminder stays
    const kept = await call(app, 'PATCH', `/api/tasks/${made.json.id}`, { baseRevision: made.json.revision, items: [{ id: item.id, text: 'Order PLA filament (2 kg)', done: false }] });
    expect(kept.json.items[0]).toMatchObject({ text: 'Order PLA filament (2 kg)', remindAt: at });
    const cleared = await call(app, 'PATCH', `/api/tasks/${made.json.id}`, { baseRevision: kept.json.revision, items: [{ id: item.id, text: 'Order PLA filament (2 kg)', done: false, remindAt: null }] });
    expect(cleared.json.items[0].remindAt).toBeUndefined();
    expect((await call(app, 'PATCH', `/api/tasks/${made.json.id}`, { baseRevision: cleared.json.revision, items: [{ id: item.id, text: 'x', remindAt: 'tomorrow' }] })).status).toBe(400);
    const withOffset = await call(app, 'PATCH', `/api/tasks/${made.json.id}`, { baseRevision: cleared.json.revision, items: [{ id: item.id, text: 'x', remindAt: '2026-11-02T09:30:00-05:00' }] });
    expect(withOffset.json.items[0].remindAt, 'kept as UTC').toBe(at);
  });

  it('reads reminders from the real checklists', async () => {
    const dir = tmpDir('aos-notify-');
    const notes = new NotesStore(dir);
    notes.createList({ title: 'Errands', projectId: null, workspaceId: null, items: [{ text: 'Order PLA filament', done: false, remindAt: new Date(Date.now() - MIN).toISOString() }] });
    const center = new NotificationCenter(dir, { lists: () => notes.listLists() });
    await center.check();
    expect(center.pending().items.map((n) => n.title)).toEqual(['Order PLA filament']);
  });
});
