import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN TEAM FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
// what is checked here is what each delivery says, not the repository observation around each turn (team-all-runtimes.test.ts)
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { hostTools } from '../agents/managed/host-tools.js';
import { RoomService } from '../orchestration/rooms.js';
import { TEAM_PROTOCOL } from '../orchestration/teams.js';
import { ORCHESTRATOR_PROTOCOL } from '../orchestration/orchestrator.js';
import { FULL_EVERY, renderChanges, renderFull, stillHeld, type BriefPart } from '../orchestration/lean.js';
import type { RoomTold } from '../../shared/rooms.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, ManagedConfig, ManagedEvent, OwnedProcessIdentity } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * Lean deliveries (2026-11-13), items A, B and H: a team member's first delivery carries the brief and the rules in full;
 * a later one carries only what changed and one line for the rules; the whole of both comes again whenever the agent
 * cannot be assumed to hold them. Every runtime is scripted (what a delivery says is composed before any runtime sees it);
 * no real CLI, server or provider is touched.
 */
const identity: OwnedProcessIdentity = { pid: 700811, createdAt: '133700000000000811', executable: 'C:\\synthetic\\runtime.exe' };
type Extra = Omit<ManagedEvent, 'seq' | 'id' | 'sessionId' | 'actionId' | 'generation' | 'observedAt'>;
class Scripted implements RuntimeAdapter {
  id = 'lean-scripted'; received: RuntimeSpec[] = []; events = new Map<string, Extra[]>(); native = new Map<string, string>();
  constructor(readonly provider: Backend) {}
  async access() { return (['restricted', 'standard'] as const).map((mode) => ({ provider: this.provider, mode, available: true })); }
  texts(sessionId: string) { return this.received.filter(s => s.osId === sessionId).map(s => s.text); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    sink.process?.(identity);
    // submits as a real runtime does: the checks joined, the submission begun, then its identity and acknowledgement
    void submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? this.native.get(spec.osId) ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); }).then((submitted) => {
      if (submitted) setTimeout(() => { for (const e of this.events.get(spec.osId)?.splice(0) ?? []) sink.event(e); sink.event({ kind: 'text', text: `${this.provider} reply`, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); }, 5);
    });
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}

/** The seven runtimes, as a teammate of each: Claude, Codex, Gemini (Standard Local), Grok, Cursor, Local · Strata, Local · Hermes. */
const RUNTIMES: Array<{ handle: string; provider: Backend; config: Omit<ManagedConfig, 'trustRuntime'>; tools: boolean; seen: boolean }> = [
  { handle: 'claude', provider: 'claude', config: { model: 'claude-fixture', policy: 'review' }, tools: true, seen: true },
  { handle: 'codex', provider: 'codex', config: { model: 'gpt-fixture', policy: 'workspace' }, tools: true, seen: true },
  { handle: 'gemini', provider: 'antigravity', config: { model: 'gemini-fixture', policy: 'review', access: 'standard', network: 'on' }, tools: true, seen: false },
  { handle: 'grok', provider: 'grok', config: { model: 'grok-4.6', policy: 'review', network: 'on' }, tools: true, seen: false },
  { handle: 'strata', provider: 'local', config: { model: 'strata:fixture', policy: 'review', access: 'restricted' }, tools: true, seen: true },
  { handle: 'hermes', provider: 'local', config: { model: 'hermes:default', policy: 'review', access: 'standard', network: 'on', localRuntime: 'hermes' }, tools: true, seen: false },
];

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture(only?: string[]) {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'lean-project', name: 'Lean project', rootPath: cwd, archived: false } as any);
  const adapters: Record<string, Scripted> = {};
  for (const p of ['claude', 'codex', 'antigravity', 'grok', 'local'] as Backend[]) adapters[p] = new Scripted(p);
  const held: { rooms?: RoomService } = {};
  // the app's own tools as app.ts hands them: an Orchestrator's, and every member's team_brief
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters, hostTools: (s, a) => { const t = [...(held.rooms?.teams.orchestratorTools(s, a) ?? []), ...(held.rooms?.teams.memberTools(s, a) ?? [])]; return t.length ? hostTools(t) : undefined; }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  const members = RUNTIMES.filter(r => !only || only.includes(r.handle)).map(r => ({ ...r, session: managed.create({ provider: r.provider, title: r.handle, projectId: 'lean-project', idempotencyKey: randomUUID(), config: { ...r.config, trustRuntime: true } as ManagedConfig }) }));
  const dataDir = path.join(h.root, 'rooms-data');
  const open = () => { const r = held.rooms = new RoomService({ floor: 'addressed', dataDir, managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 }); r.start(); return r; };
  let rooms = open();
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const snap = rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Lean team', objective: 'Ship multiply(a, b) with a check.', participants: members.map(m => ({ sessionId: m.session.id, handle: m.handle, role: m.handle === 'codex' ? 'Implementer' : 'Reviewer' })) });
  const teamId = snap.team.id, room = snap.team.conversations[0]!;
  const texts = (handle: string) => { const m = members.find(x => x.handle === handle)!; return adapters[m.provider]!.texts(m.session.id); };
  const specs = (handle: string) => { const m = members.find(x => x.handle === handle)!; return adapters[m.provider]!.received.filter(s => s.osId === m.session.id); };
  const idle = async () => { await waitFor(() => !rooms.teams.snapshot(teamId).busy && !rooms.snapshot(room).deliveries.some(d => d.state === 'queued' || d.state === 'sending'), 30_000); };
  /** One user message to the named members (all by default), and every reply settled. */
  const say = async (text: string, to = members.map(m => m.handle)) => { rooms.send(room, { idempotencyKey: randomUUID(), text: `${to.map(t => `@${t}`).join(' ')} ${text}` }); await waitFor(() => to.every(t => texts(t).some(x => x.includes(text))), 30_000); await idle(); };
  return { h, managed, adapters, members, teamId, room, texts, specs, idle, say, get rooms() { return rooms; }, restart: async () => { await rooms.stop(); rooms = open(); return rooms; } };
}
const FIRST_RULE = TEAM_PROTOCOL.split('\n')[0]!;

describe('lean deliveries: every runtime is told the brief and rules once, then what changed', () => {
  it('each of the seven runtimes: a full first delivery, then only the new task and one line for the rules; team_brief gives the whole of both', async () => {
    const f = fixture();
    f.rooms.teams.createTask(f.teamId, { key: randomUUID(), title: 'Add multiply(a, b)', owner: 'codex' });
    await f.say('Please look at the plan.');
    for (const m of f.members) {
      const [first] = f.texts(m.handle);
      expect(first, m.handle).toContain('Team brief · revision');
      expect(first, m.handle).toContain('> Objective (from the user): Ship multiply(a, b) with a check.');
      expect(first, m.handle).toContain('> - T1 [');
      expect(first, m.handle).toContain(FIRST_RULE);
    }
    // the board changes: a new task, and the user records a decision
    f.rooms.teams.createTask(f.teamId, { key: randomUUID(), title: 'Review multiply', owner: 'claude', dependsOn: ['T1'] });
    f.rooms.teams.addDecision(f.teamId, { key: randomUUID(), text: 'Use plain JavaScript, no new dependency.' });
    await f.say('Anything to add?');
    for (const m of f.members) {
      const second = f.texts(m.handle)[1]!;
      expect(second, m.handle).toMatch(/Team brief · revision \d+ · what changed since you were given it at revision \d+/);
      expect(second, m.handle).toContain('> - T2 [To do · claude · after T1] Review multiply (new since)');
      expect(second, m.handle).toContain('> - D1: Use plain JavaScript, no new dependency. (new since)');
      // nothing that did not change: not the objective, not the task the agent was told of, not the roster, not the rules
      expect(second, m.handle).not.toContain('Objective (from the user)');
      expect(second, m.handle).not.toContain('Add multiply(a, b)');
      expect(second, m.handle).not.toContain('Team (you are');
      expect(second, m.handle).not.toContain(FIRST_RULE);
      expect(second, m.handle).toContain('Team protocol (from Lattice Aspect): as given in full earlier in this conversation, unchanged');
      // what each runtime can do about it: read both whole with team_brief (every runtime since 2026-11-20), or wait for the refresh
      if (m.tools) expect(second, m.handle).toContain('team_brief gives the whole brief and protocol as they are now.');
      else expect(second, m.handle).toContain(`Both come again in full within ${FULL_EVERY.unseen} deliveries.`);
      // the room messages, the request and its framing are as before
      expect(second.startsWith(`[Lattice Aspect team "Lean team" · conversation "Team conversation": you are @${m.handle}`), m.handle).toBe(true);
      expect(second, m.handle).toContain("The user's request to you now:");
    }
    // team_brief: the whole brief and protocol now, for each runtime that takes the app's tools; none where it cannot
    for (const m of f.members) {
      const spec = f.specs(m.handle).at(-1)!;
      if (!m.tools) { expect(spec.hostTools?.specs.map(t => t.name) ?? [], m.handle).not.toContain('team_brief'); continue; }
      expect(spec.hostTools?.specs.map(t => t.name), m.handle).toContain('team_brief');
      const whole = await spec.hostTools!.call('team_brief', {}, { callId: `brief-${m.handle}` });
      expect(whole.success, m.handle).toBe(true);
      expect(whole.text, m.handle).toContain('> Objective (from the user): Ship multiply(a, b) with a check.');
      expect(whole.text, m.handle).toContain('> - T2 [To do · claude · after T1] Review multiply');
      expect(whole.text, m.handle).toContain(FIRST_RULE);
    }
    // nothing changed: one line for the brief
    await f.say('Thanks.', ['claude', 'grok']);
    for (const handle of ['claude', 'grok']) {
      const third = f.texts(handle)[2]!;
      expect(third, handle).toMatch(/Team brief · revision \d+: nothing in it changed since you were given it at revision \d+\./);
      expect(third, handle).not.toContain('> - T2');
    }
  }, 90_000);

  it('a task that changes is said as it is now, a cancelled one is said to be cancelled, and the rest is not repeated', async () => {
    const f = fixture(['claude']);
    f.rooms.teams.createTask(f.teamId, { key: randomUUID(), title: 'First thing', owner: 'claude' });
    f.rooms.teams.createTask(f.teamId, { key: randomUUID(), title: 'Second thing', owner: 'claude' });
    await f.say('Start.');
    f.rooms.teams.updateTask(f.teamId, 'T1', { title: 'First thing, renamed' });
    f.rooms.teams.updateTask(f.teamId, 'T2', { status: 'cancelled' });
    await f.say('Again.');
    const second = f.texts('claude')[1]!;
    expect(second).toContain('> Tasks that changed (as the board shows them now):');
    expect(second).toContain('First thing, renamed');
    expect(second).toContain('> - T2 was cancelled.');
    expect(second).not.toContain('(new since)');
  }, 60_000);
});

describe('lean deliveries: what a change says, part by part (lean.ts)', () => {
  const told = (parts: BriefPart[]): RoomTold => { const f = renderFull(parts, 7000); return { sessionId: 's', at: '2026-11-13T00:00:00.000Z', revision: 1, since: 0, rules: 'r', parts: f.parts, items: f.items }; };
  it('a block whole when it changes, a list item by item, words for what left, a window that slides quietly, and the agent\'s own report never repeated', () => {
    const before: BriefPart[] = [
      { key: 'objective', text: 'Objective (from the user): one' },
      { key: 'report', fullOnly: true, text: 'Your last report (07:00 UTC): started.' },
      { key: 'tasks', header: 'Tasks (board order):', items: [{ id: 'a', label: 'T1', text: '- T1 [To do] first' }, { id: 'b', label: 'T2', text: '- T2 [To do] second' }] },
      { key: 'changes', window: true, header: 'Recent file changes:', items: [{ id: 'x', label: 'a.js', text: '- a.js · 07:00' }] },
    ];
    const after: BriefPart[] = [
      { key: 'objective', text: 'Objective (from the user): two' },
      { key: 'report', fullOnly: true, text: 'Your last report (08:00 UTC): moved on.' },
      { key: 'tasks', header: 'Tasks (board order):', items: [{ id: 'a', label: 'T1', text: '- T1 [Done] first' }, { id: 'c', label: 'T3', text: '- T3 [To do] third' }] },
      { key: 'changes', window: true, header: 'Recent file changes:', items: [{ id: 'y', label: 'b.js', text: '- b.js · 08:00' }] },
    ];
    const out = renderChanges(after, told(before), (list, _id, label) => (list === 'tasks' ? `${label} was cancelled.` : undefined), 7000);
    expect(out.lines).toEqual(['Objective (from the user): two', 'Tasks that changed (as the board shows them now):', '- T1 [Done] first', '- T3 [To do] third (new since)', '- T2 was cancelled.', 'Recent file changes since then (repository evidence and teammate reports):', '- b.js · 08:00']);
    // what it holds next: the new task told, the cancelled one gone, the window's old item dropped
    expect(Object.keys(out.items.tasks!).sort()).toEqual(['a', 'c']);
    expect(Object.keys(out.items.changes!)).toEqual(['y']);
    // nothing changed: nothing said
    const same = renderChanges(after, { ...told(after) }, () => undefined, 7000);
    expect(same.lines).toEqual([]);
    // the cap: what does not fit is not counted as told, and comes next time
    const capped = renderChanges(after, told(before), () => undefined, 40);
    expect(capped.lines.at(-1)).toBe('[… more changes than fit here; the rest come in your next delivery]');
    expect(capped.items.tasks!.c).toBeUndefined();
  });
  it('stillHeld: why the whole is given again', () => {
    const t: RoomTold = { sessionId: 's', nativeId: 'n', at: '2026-11-13T00:00:00.000Z', revision: 1, since: 0, rules: 'r', parts: {}, items: {} };
    const now = { sessionId: 's', nativeId: 'n', rules: 'r', seen: false };
    expect(stillHeld(undefined, now)).toMatchObject({ held: false, why: 'first' });
    expect(stillHeld(t, now)).toEqual({ held: true });
    expect(stillHeld(t, { ...now, sessionId: 'other' })).toMatchObject({ held: false });
    expect(stillHeld(t, { ...now, nativeId: 'other' })).toMatchObject({ held: false, why: 'a new native session' });
    expect(stillHeld(t, { ...now, mark: '2026-11-13T00:00:01.000Z' })).toMatchObject({ held: false });
    expect(stillHeld(t, { ...now, mark: '2026-11-12T23:59:59.000Z' })).toEqual({ held: true });
    expect(stillHeld(t, { ...now, rules: 'other' })).toMatchObject({ held: false, why: 'other rules' });
    expect(stillHeld({ ...t, since: FULL_EVERY.unseen - 1 }, now)).toMatchObject({ held: false, why: 'the refresh' });
    expect(stillHeld({ ...t, since: FULL_EVERY.unseen - 1 }, { ...now, seen: true })).toEqual({ held: true });
    expect(stillHeld({ ...t, since: FULL_EVERY.seen - 1 }, { ...now, seen: true })).toMatchObject({ held: false, why: 'the refresh' });
  });
});

describe('lean deliveries: the whole of both again when the agent may no longer hold them', () => {
  it('after its runtime reports a compaction (Claude, Codex) or Strata leaves turns out to fit, the next delivery is full; Gemini, Grok, Cursor and Hermes report none', async () => {
    const f = fixture(['claude', 'codex', 'strata', 'grok']);
    await f.say('One.');
    const by = (handle: string) => f.members.find(m => m.handle === handle)!;
    f.adapters.claude!.events.set(by('claude').session.id, [{ kind: 'diagnostic', text: 'Claude compacted this conversation: its own summary now stands for the earlier messages.', detail: { compacted: true } }]);
    f.adapters.codex!.events.set(by('codex').session.id, [{ kind: 'tool', text: 'contextCompaction', itemId: 'cc-1', detail: { type: 'contextCompaction', phase: 'completed' } }]);
    f.adapters.local!.events.set(by('strata').session.id, [{ kind: 'diagnostic', text: 'To fit the model\'s window (8,000 tokens, the server\'s), the first 2 turns are left out, listed in its instructions. Nothing saved is removed; recall_result reads any of them again.' }]);
    await f.say('Two.');
    for (const handle of ['claude', 'codex', 'strata', 'grok']) { expect(f.texts(handle)[1], handle).toContain('nothing in it changed since you were given it'); expect(f.texts(handle)[1], handle).not.toContain(FIRST_RULE); }
    expect(f.managed.get(by('claude').session.id).compactedAt).toBeDefined();
    expect(f.managed.get(by('grok').session.id).compactedAt).toBeUndefined();
    await f.say('Three.');
    for (const handle of ['claude', 'codex', 'strata']) { expect(f.texts(handle)[2], handle).toContain(FIRST_RULE); expect(f.texts(handle)[2], handle).toContain('> Objective (from the user)'); }
    expect(f.texts('grok')[2]).not.toContain(FIRST_RULE);
  }, 90_000);

  it('a new native session, a role change (teammate to Orchestrator and back) and the refresh each give both in full; a restart keeps what was told', async () => {
    const f = fixture(['claude', 'grok']);
    const claude = f.members.find(m => m.handle === 'claude')!.session.id, grok = f.members.find(m => m.handle === 'grok')!.session.id;
    await f.say('One.');
    // a restart of the service between deliveries: what was told is kept, so nothing is repeated and nothing assumed
    await f.restart();
    await f.say('Two.');
    expect(f.texts('claude')[1]).not.toContain(FIRST_RULE);
    // its native session is replaced (it could not be resumed): the new one was told nothing
    (f.managed.get(grok).binding as { nativeId?: string }).nativeId = 'another-native-session';
    f.adapters.grok!.native.set(grok, 'another-native-session');
    await f.say('Three.', ['grok']);
    expect(f.texts('grok')[2]).toContain(FIRST_RULE);
    // Claude becomes the team's Orchestrator: its rules change, so they come whole, and its brief has no board (team_status)
    f.rooms.teams.setOrchestrator(f.teamId, { key: randomUUID(), sessionId: claude });
    f.rooms.teams.createTask(f.teamId, { key: randomUUID(), title: 'A task for the board', owner: 'grok' });
    await f.say('Four.', ['claude']);
    const lead = f.texts('claude')[2]!;
    expect(lead).toContain(ORCHESTRATOR_PROTOCOL.split('\n')[1]!);
    expect(lead).not.toContain(FIRST_RULE);
    expect(lead).toContain('> Tasks: team_status shows the board as it is now');
    expect(lead).not.toContain('Tasks (board order):');
    expect(lead).not.toContain('A task for the board');
    // and back to a teammate: the team protocol whole again, and the board with it
    f.rooms.teams.removeOrchestrator(f.teamId);
    await f.say('Five.', ['claude']);
    const back = f.texts('claude')[3]!;
    expect(back).toContain(FIRST_RULE);
    expect(back).toContain('> - T1 [To do · grok] A task for the board');
    // the refresh: Cursor's history is not seen, so after FULL_EVERY.unseen - 1 deliveries of changes the next is full
    const before = f.texts('grok').length;
    for (let i = 0; i < FULL_EVERY.unseen; i++) await f.say(`Refresh ${i}.`, ['grok']);
    const sent = f.texts('grok').slice(before);
    const full = sent.map(t => t.includes(FIRST_RULE));
    // counted from Three (full): seven deliveries of changes, then the eighth in full
    expect(full.filter(Boolean)).toHaveLength(1);
    expect(full.indexOf(true)).toBe(FULL_EVERY.unseen - 1);
  }, 120_000);
});
