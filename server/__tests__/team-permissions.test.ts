import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN TEAM FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService } from '../orchestration/rooms.js';
import type { WorktreeService } from '../orchestration/worktrees.js';
import { describeConfigChange, describeModelChange } from '../../shared/access.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, ManagedConfig, OwnedProcessIdentity } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * Editing a teammate's permissions on an existing team (2026-11-07, the owner: "I also need to be able to edit the permissions of
 * created teams after their creation"). The change goes through the managed configure route the model edits already use:
 * saved with its compare-and-swap, refused while a turn is active, queued or unresolved, a widening confirmed first, the
 * worktree kept, and the team's activity says what changed in the editor's words.
 */
const identity: OwnedProcessIdentity = { pid: 700301, createdAt: '133700000000000301', executable: 'C:\\synthetic\\runtime.exe' };
class ScriptedRuntime implements RuntimeAdapter {
  id = 'team-permissions-scripted'; received: RuntimeSpec[] = []; hold = false; private held: Array<() => void> = [];
  constructor(readonly provider: Backend) {}
  release() { for (const run of this.held.splice(0)) run(); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    sink.process?.(identity);
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); the reply
    // waits for that submission
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    const run = () => void submitted.then((ok) => { if (!ok) return; sink.event({ kind: 'text', text: `${this.provider} reply`, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); });
    if (this.hold) this.held.push(run); else setTimeout(run, 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

/** A builder (Codex, edits) and a reviewer (Claude, review only) in one project folder; the reviewer works in its own worktree. */
function fixture() {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'), worktree = path.join(h.root, 'worktrees', 'reviewer'); fs.mkdirSync(cwd); fs.mkdirSync(worktree, { recursive: true });
  h.ctx.store.state.projects.push({ id: 'team-project', name: 'Team project', rootPath: cwd, archived: false } as any);
  const claude = new ScriptedRuntime('claude'), codex = new ScriptedRuntime('codex');
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude, codex }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector, worktrees: { isAgentWorktree: (folder) => folder === worktree } });
  h.ctx.agents.managed = managed;
  const builder = managed.create({ provider: 'codex', title: 'Builder', projectId: 'team-project', idempotencyKey: randomUUID(), config: { model: 'gpt-fixture', policy: 'workspace', trustRuntime: true } });
  const reviewer = managed.create({ provider: 'claude', title: 'Reviewer', projectId: 'team-project', workRoot: worktree, idempotencyKey: randomUUID(), config: { model: 'claude-fixture', policy: 'review', trustRuntime: true } });
  // a stand-in worktree service: the reviewer's folder is an agent worktree of the project
  const worktrees = { isAgentWorktree: (folder: string) => folder === worktree, describe: (folder: string) => folder === worktree ? { path: worktree, cwd: worktree, branch: 'agent/reviewer', base: 'main', baseAt: new Date().toISOString() } : undefined } as unknown as WorktreeService;
  const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, worktrees, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
  rooms.start();
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const snap = rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Permissions team', objective: 'Edit permissions after creation.', participants: [{ sessionId: builder.id, handle: 'builder', role: 'Implementer' }, { sessionId: reviewer.id, handle: 'reviewer', role: 'Reviewer' }] });
  const teamId = snap.team.id;
  return { h, managed, claude, codex, builder, reviewer, cwd, worktree, teamId, rooms, room: snap.team.conversations[0]!, snap: () => rooms.teams.snapshot(teamId), activity: () => rooms.teams.snapshot(teamId).activity.map(a => a.text) };
}

describe('editing a teammate\'s permissions on an existing team (2026-11-07)', () => {
  it('saves the change with the compare-and-swap, confirms a widening first, keeps the worktree and records it in the team activity', () => {
    const f = fixture();
    const before = f.managed.get(f.reviewer.id), rev = before.configVersion, next: ManagedConfig = { ...before.config, network: 'ask', domains: ['docs.example.com'] };
    // reaching more (the network) is never a side effect of an edit
    expect(() => f.managed.configure(f.reviewer.id, rev, next)).toThrow(/can ask you for network access/);
    expect(f.managed.get(f.reviewer.id).configVersion).toBe(rev);
    const after = f.managed.configure(f.reviewer.id, rev, next, true);
    expect(after.configVersion).toBe(rev + 1);
    expect(after.config.network).toBe('ask'); expect(after.config.domains).toEqual(['docs.example.com']);
    // a teammate in its own worktree keeps it: the change touches nothing but the configuration
    expect(after.cwd).toBe(f.worktree); expect(f.snap().participants.find(p => p.handle === 'reviewer')!.workRoot?.cwd).toBe(f.worktree);
    // the roster reads the new configuration at once
    const view = f.snap().participants.find(p => p.handle === 'reviewer')!;
    expect(view.configVersion).toBe(rev + 1); expect(view.accessSummary?.networkMode).toBe('ask');
    expect(f.activity()).toContain('You changed @reviewer\'s permissions: network Off → Ask when needed; destinations docs.example.com. It applies from its next reply.');
    // a stale revision (another window saved first) changes nothing
    expect(() => f.managed.configure(f.reviewer.id, rev, { ...next, network: 'on' }, true)).toThrow(/The settings changed, or a reply is running/);
    expect(f.managed.get(f.reviewer.id).config.network).toBe('ask'); expect(f.managed.get(f.reviewer.id).configVersion).toBe(rev + 1);
    // the exact retry of a lost response is accepted silently and recorded once
    expect(f.managed.configure(f.reviewer.id, rev, next, true).configVersion).toBe(rev + 1);
    expect(f.activity().filter(t => t.includes('@reviewer\'s permissions'))).toHaveLength(1);
  });

  it('narrowing needs no confirmation, and a model change is said as one', () => {
    const f = fixture();
    const b = f.managed.get(f.builder.id), rev = b.configVersion;
    const narrowed = f.managed.configure(f.builder.id, rev, { ...b.config, policy: 'review', role: 'review' });
    expect(narrowed.config.policy).toBe('review'); expect(narrowed.configVersion).toBe(rev + 1);
    expect(f.snap().participants.find(p => p.handle === 'builder')!.policy).toBe('review');
    expect(f.activity()).toContain('You changed @builder\'s permissions: working role Edit → Review. It applies from its next reply.');
    const retuned = f.managed.configure(f.builder.id, rev + 1, { ...narrowed.config, model: 'gpt-fixture-2', effort: 'high' });
    expect(retuned.configVersion).toBe(rev + 2);
    expect(f.activity()).toContain('You changed @builder\'s model to gpt-fixture-2 (high reasoning).');
    // nothing a person chooses changed: no line
    const same = f.managed.configure(f.builder.id, rev + 2, { ...retuned.config });
    expect(same.configVersion).toBe(rev + 3);
    expect(f.activity().filter(t => t.startsWith('You changed @builder'))).toHaveLength(2);
  });

  it('is refused while the teammate\'s turn is active and applies once it has settled', async () => {
    const f = fixture();
    f.codex.hold = true;
    f.rooms.send(f.room, { idempotencyKey: randomUUID(), text: '@builder Add the multiply function.' });
    await waitFor(() => f.codex.received.length === 1 && f.managed.get(f.builder.id).execution !== 'idle', 15000);
    // Codex Standard Local offers network On only (measured 2026-10-11): the one widening it can take
    const live = f.managed.get(f.builder.id), rev = live.configVersion, attempt: ManagedConfig = { ...live.config, network: 'on' };
    expect(() => f.managed.configure(f.builder.id, rev, attempt, true)).toThrow(/a reply is running, waiting or still needs review/);
    expect(f.managed.get(f.builder.id).config.network).toBeUndefined(); expect(f.managed.get(f.builder.id).configVersion).toBe(rev);
    expect(f.activity().some(t => t.includes('@builder\'s permissions'))).toBe(false);
    f.codex.release();
    await waitFor(() => !f.snap().busy && f.managed.get(f.builder.id).execution === 'finished', 15000);
    expect(() => f.managed.configure(f.builder.id, rev, attempt)).toThrow(/uses the network/);
    const after = f.managed.configure(f.builder.id, rev, attempt, true);
    expect(after.configVersion).toBe(rev + 1); expect(after.config.network).toBe('on');
    expect(f.activity()).toContain('You changed @builder\'s permissions: network Off → On. It applies from its next reply.');
  });

  it('describes a change in the permissions editor\'s words', () => {
    const base: ManagedConfig = { model: 'claude-fixture', policy: 'review', trustRuntime: true };
    expect(describeConfigChange('claude', base, base)).toEqual([]);
    expect(describeConfigChange('claude', base, { ...base, access: 'standard', policy: 'workspace', role: 'test', approvals: 'scoped', mcp: ['maya'], grants: ['browser'], locations: [{ path: 'C:\\Shared\\docs', write: false }] }))
      .toEqual(['working role Review → Test', 'filesystem Project Restricted → Standard Local', 'locations +C:\\Shared\\docs (read only)', 'approvals Ask every time → Within scope', 'MCP servers +maya', 'tools +Browser use']);
    expect(describeConfigChange('codex', { ...base, access: 'restricted', tools: ['node'], network: 'on', domains: ['a.example.com', 'b.example.com'], mcp: ['maya'] }, { ...base, access: 'restricted', tools: ['node', 'git'], network: 'on' }))
      .toEqual(['development tools Node.js and Git', 'any destination', 'MCP servers −maya']);
    expect(describeModelChange(base, base)).toBeUndefined();
    expect(describeModelChange(base, { ...base, model: 'claude-other' })).toBe('claude-other');
    expect(describeModelChange({ ...base, effort: 'high' }, base)).toBe('claude-fixture (default reasoning)');
  });
});
