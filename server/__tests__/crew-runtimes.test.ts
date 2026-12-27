import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeAccess, effectiveAccess, permissionOptions, permissionProblem, widens } from '../../shared/access.js';
import { MANAGED_RUNTIMES, managedOnly } from '../../shared/crew-runtimes.js';
import { callsigns, runtimeLabel, setCrewNames, CALLSIGN, RUNTIME_NAME } from '../../shared/identity.js';
import { grantAvailable } from '../../shared/tools.js';
import { createRoomStorage } from '../orchestration/rooms-storage.js';
import { fakeShim, testApp } from './helpers.js';

/**
 * Grok and Cursor as runtimes beside Claude, Codex and Gemini (2026-11-04, WP10b): the registry entries, the permission
 * choices each can enforce, and one whole turn of each through the managed service with its stand-in CLI as an npm-style
 * shim, a permission request answered from the Requests panel's API. Nothing here starts the real Grok or Cursor CLI.
 */
const fixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const wait = async (until: () => boolean, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 50))) if (until()) return; throw new Error('timed out'); };

describe('Grok, Cursor and OpenCode in the shared registry', () => {
  it('are offered by the New agent panel, named, and run only as managed agents', (ctx) => {
    expect(MANAGED_RUNTIMES).toEqual(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']);
    expect(RUNTIME_NAME).toMatchObject({ grok: 'Grok', cursor: 'Cursor (removed)', opencode: 'OpenCode' });
    expect(CALLSIGN).toMatchObject({ grok: 'Vega', cursor: 'Cursor (removed)', opencode: 'OpenCode' });
    expect(['grok', 'antigravity', 'opencode'].every(managedOnly)).toBe(true);
    expect(managedOnly('claude') || managedOnly('codex')).toBe(false);
    expect(runtimeLabel('grok')).toBe('Grok');
    setCrewNames(true); ctx.onTestFinished(() => setCrewNames(false));
    expect([...callsigns([{ id: 'a', provider: 'cursor' }, { id: 'b', provider: 'grok' }, { id: 'c', provider: 'cursor' }]).values()]).toEqual(['Cursor (removed)', 'Vega', 'Cursor (removed) 2']);
  });

  it('offer only what each can enforce on Windows', () => {
    for (const p of ['grok'] as const) {
      expect(effectiveAccess(p, {})).toBe('standard');
      expect(permissionProblem(p, { policy: 'review', access: 'restricted' })).toMatch(/only runs in Standard Local/);
      expect(permissionProblem(p, { policy: 'workspace', role: 'test' })).toMatch(/review or edit/);
      expect(grantAvailable(p, 'subagents').available).toBe(false);
    }
    const grok = permissionOptions('grok', 'standard', { provider: 'grok', mode: 'standard', available: true });
    // 2026-11-10: its web tools on with the network On, and Agentic OS answering its requests for Within scope and Trusted
    expect(grok.network.filter(c => c.available).map(c => c.value)).toEqual(['off', 'on']);
    expect(grok.network.find(c => c.value === 'ask')!.reason).toMatch(/isn't known whether Grok asks/);
    expect(grok.network.find(c => c.value === 'on')!.note).toMatch(/Web search and web fetch run without asking, to any website\. Nothing limits it/);
    expect(grok.approvals.filter(c => c.available).map(c => c.value)).toEqual(['ask', 'scoped', 'trusted']);
    expect(grok.approvals.find(c => c.value === 'scoped')!.note).toMatch(/inside its folder.*still go to your Requests panel.*"always allow" is never used/);
    expect(grok.approvals.find(c => c.value === 'trusted')!.note).toMatch(/can do anything you could on this PC.*In any role, Review included, it works like the Edit role, with nothing refused for its role/);
    expect(permissionProblem('grok', { policy: 'workspace', approvals: 'scoped' })).toBeUndefined();
    expect(permissionProblem('grok', { policy: 'workspace', approvals: 'trusted', network: 'on' })).toBeUndefined();
    // Trusted in any role since 2026-11-10 (the owner: "Why do we keep limiting Codex?!"), with every tool since 2026-11-12: a Trusted reviewer runs as its Edit role does
    expect(permissionProblem('grok', { policy: 'review', approvals: 'trusted' })).toBeUndefined();
    expect(permissionProblem('grok', { policy: 'review', network: 'ask' })).toMatch(/isn't known whether Grok asks/);
    expect(permissionProblem('grok', { policy: 'workspace', approvals: 'ask', network: 'off' })).toBeUndefined();
    expect(permissionOptions('cursor', 'standard').approvals).toEqual([]);
    const card = describeAccess({ provider: 'grok', config: { policy: 'workspace', approvals: 'ask' }, cwd: 'C:\\work' });
    expect(card).toMatchObject({ mode: 'standard', reads: 'account', network: 'off', writes: ['C:\\work'], approvals: 'ask' });
    expect(card.limits.join(' ')).toMatch(/not enforced|only works on Linux and macOS/);
  });

  it('describe the new choices as they are enforced, and an agent that chose none reads exactly as before', () => {
    const before = describeAccess({ provider: 'grok', config: { policy: 'workspace' }, cwd: 'C:\\work' });
    expect(before).toMatchObject({ network: 'off', approvals: 'ask', approvalsDetail: 'Every edit and command waits for your approval in the Requests panel.', networkDetail: 'Off for its web tools. A command you approve can still reach the network.' });
    expect(before.tools).toMatch(/no web search or fetch/);
    const open = describeAccess({ provider: 'grok', config: { policy: 'workspace', network: 'on', approvals: 'trusted' }, cwd: 'C:\\work' });
    expect(open).toMatchObject({ network: 'on', networkMode: 'on', approvals: 'trusted' });
    expect(open.tools).toMatch(/web search and web fetch/);
    expect(open.enforcement).toMatch(/the app says yes, once each, to every request it asks about.*Its own "always allow" is never used/);
    expect(open.approvalsDetail).toMatch(/Nothing waits for you/);
    expect(open.limits.join(' ')).toMatch(/Trusted: its commands run without asking and have no limits/);
    const scoped = describeAccess({ provider: 'grok', config: { policy: 'workspace', approvals: 'scoped' }, cwd: 'C:\\work' });
    expect(scoped.limits.join(' ')).toMatch(/paths Grok names.*a move that doesn't say where it goes, waits for you/);
  });

  it('Grok with Within scope or Trusted and network Off is not shown as having no network: only its web tools are off (review of 2026-11-10)', () => {
    for (const approvals of ['scoped', 'trusted'] as const) {
      const card = describeAccess({ provider: 'grok', config: { policy: 'workspace', network: 'off', approvals }, cwd: 'C:\\work' });
      expect(card).toMatchObject({ network: 'on', networkMode: 'off', approvals });
      expect(card.networkDetail).toMatch(/^Its web tools are off, but the network isn't blocked: a command it runs.*can reach it\.$/);
      expect(card.tools).toMatch(/no web search or fetch/);
      expect(card.limits.join(' ')).toMatch(/reach the network \(Off only switches off its web tools\)/);
      expect(card.enforcement).toMatch(/the app refuses any request that names a path in your notes folder or those folders, whatever its approvals/);
    }
    // the choice's notes say the same
    const grok = permissionOptions('grok', 'standard', { provider: 'grok', mode: 'standard', available: true });
    expect(grok.network.find(c => c.value === 'off')!.note).toMatch(/Web search and web fetch are switched off and blocked\. Its commands can still reach the network/);
    expect(grok.approvals.find(c => c.value === 'trusted')!.note).toMatch(/every request Grok asks about \(edits, commands, its other tools\).*can do anything you could on this PC, network included.*the app's protected folders is still refused, and in your notes folder too unless you let your agents change your notes/);
    expect(grok.approvals.find(c => c.value === 'scoped')!.note).toMatch(/read, edit, deletion or move.*a move must say where it goes.*notes folder or the app's protected folders is refused/);
    // Ask with network Off stays as it was: every command waits for you
    expect(describeAccess({ provider: 'grok', config: { policy: 'workspace', network: 'off', approvals: 'ask' }, cwd: 'C:\\work' })).toMatchObject({ network: 'off', networkDetail: 'Off for its web tools. A command you approve can still reach the network.' });
  });

  it('widening an existing agent to them still asks for its confirmation', () => {
    const was = { access: 'standard' as const, policy: 'workspace' as const };
    expect(widens('grok', was, { ...was, network: 'on' })).toEqual(['uses the network']);
    expect(widens('grok', was, { ...was, approvals: 'scoped' })).toEqual(['works inside its limits without asking you each time']);
    expect(widens('grok', was, { ...was, approvals: 'trusted' })).toEqual(['runs its commands without asking you']);
    expect(widens('grok', { ...was, network: 'on', approvals: 'trusted' }, was)).toEqual([]);
  });
});

describe('Grok and Cursor in the managed service', () => {
  it('says when a CLI is missing, and creates agents only as each can run them', async () => {
    const { ctx } = testApp();
    const managed = ctx.agents.managed!;
    expect(managed.activation('grok')).toMatch(/CLI \(grok\) isn’t installed/);
    expect(managed.activation('cursor')).toBe('Cursor (removed)');
    const grok = await managed.catalog('grok');
    expect(grok.capabilities).toMatchObject({ approvals: { state: 'fixture-tested' }, interrupt: { state: 'fixture-tested' }, questions: { state: 'unsupported' } });
    const cursor = await managed.catalog('cursor');
    expect(cursor).toMatchObject({ capabilities: {}, models: [], unavailable: 'Cursor (removed)' });
    const base = { model: 'grok-4.6', policy: 'review' as const, trustRuntime: true };
    expect(managed.create({ idempotencyKey: 'grok-create-0001', provider: 'grok', config: base })).toMatchObject({ provider: 'grok' });
    // its web tools follow its network since 2026-11-10; Ask stays refused (whether it asks first is not measured)
    expect(managed.create({ idempotencyKey: 'grok-create-0002', provider: 'grok', config: { ...base, network: 'on' } })).toMatchObject({ provider: 'grok', config: { network: 'on' } });
    expect(() => managed.create({ idempotencyKey: 'grok-create-0003', provider: 'grok', config: { ...base, network: 'ask' } })).toThrow(/isn't known whether Grok asks/);
    // Trusted in any role since 2026-11-10 (the owner: "Why do we keep limiting Codex?!")
    expect(managed.create({ idempotencyKey: 'grok-create-0004', provider: 'grok', config: { ...base, approvals: 'trusted' } })).toMatchObject({ provider: 'grok', config: { approvals: 'trusted' } });
    expect(() => managed.create({ idempotencyKey: 'cursor-create-0002', provider: 'cursor', config: { model: 'auto', policy: 'review', trustRuntime: true, network: 'off' } })).toThrow(/Cursor \(removed\)/);
    expect(managed.mcpServers('grok')).toEqual([]);
  });

  it('reopens an app-owned conversation and its team and room after retirement, and refuses a new turn', async () => {
    const first = testApp();
    const { ctx, config } = first;
    const session = ctx.agents.managed!.create({ provider: 'grok', idempotencyKey: 'legacy-member-001', title: 'Saved conversation', config: { model: 'historical-model', policy: 'review', trustRuntime: true } });
    const team = ctx.rooms.teams.create({ idempotencyKey: 'legacy-team-001', name: 'Saved team', objective: 'Retained work', participants: [{ sessionId: session.id, handle: 'member' }] });
    await ctx.rooms.stop();
    const file = ctx.orchestration.store.file;
    const before = JSON.parse(fs.readFileSync(file, 'utf8'));
    const record = before.managed.sessions.find((s: { id: string }) => s.id === session.id);
    record.provider = 'cursor';
    record.key = 'cursor:' + session.id;
    fs.writeFileSync(file, JSON.stringify(before));
    const roomsStorage = createRoomStorage({ dataDir: config.dataDir, backend: ctx.rooms.storageBackend });
    const rooms = roomsStorage.load().state;
    for (const room of [...rooms.rooms, ...rooms.teams]) for (const member of room.participants) if (member.sessionId === session.id) (member as { provider: string }).provider = 'cursor';
    roomsStorage.save(rooms);
    const next = testApp({ dataDir: config.dataDir });
    try {
      const saved = await next.ctx.agents.get('cursor', session.id);
      expect(saved).toMatchObject({ title: 'Saved conversation', send: [], sendBlockedReason: 'Cursor (removed)' });
      expect(next.ctx.agents.transcript('cursor', session.id, {}).key).toBe(saved.key);
      const restored = next.ctx.rooms.teams.snapshot(team.team.id);
      expect(restored.team.name).toBe('Saved team');
      expect(restored.participants).toContainEqual(expect.objectContaining({ sessionId: session.id, provider: 'cursor' }));
      next.ctx.store.state.preferences.warmStart = true;
      await expect(next.ctx.agents.managed!.warmUp(session.id)).resolves.toEqual({ state: 'cold', reason: 'Cursor (removed)' });
      await expect(next.ctx.agents.managed!.send(session.id, { idempotencyKey: 'legacy-send-001', text: 'hello' })).rejects.toThrow('Cursor (removed)');
    } finally { await next.ctx.rooms.stop(); }
  });

  it('runs a Grok turn with its stand-in and answers a request on the way', async () => {
    const { ctx, root, config } = testApp();
    const bin = path.join(root, 'bin');
    config.providers.grokBinary = fakeShim(bin, 'grok', fixture('fake-grok.cjs'));
    const managed = ctx.agents.managed!;
    expect(managed.activation('grok')).toBeUndefined();
    expect((await managed.catalog('grok')).models.map(m => m.id)).toEqual(['grok-4.6', 'grok-code-fast-1']);
    expect((await managed.catalog('cursor')).models).toEqual([]);

    const g = managed.create({ idempotencyKey: 'grok-turn-0001', provider: 'grok', title: 'Grok editor', config: { model: 'grok-4.6', policy: 'workspace', approvals: 'ask', trustRuntime: true } });
    await managed.send(g.id, { idempotencyKey: 'grok-send-0001', text: 'Please [ask] to run the tests.' });
    await wait(() => managed.snapshot(g.id).requests.some(r => r.state === 'pending'));
    const pending = managed.snapshot(g.id).requests.find(r => r.state === 'pending')!;
    expect(pending).toMatchObject({ kind: 'approval', title: 'Grok: Run npm test' });
    await managed.answer(pending.id, pending.binding, { decision: 'allow-once' });
    await wait(() => managed.get(g.id).execution === 'finished');
    const text = managed.snapshot(g.id).events.filter(e => e.kind === 'text').map(e => e.text).join('');
    expect(text).toContain('Run npm test was approved.');
    expect(managed.get(g.id).binding.nativeId).toMatch(/^[0-9a-f-]{36}$/);

  }, 120_000);
});
