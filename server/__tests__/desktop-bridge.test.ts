import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN BRIDGE FIXTURES'); } }));
import { DesktopBridge, desktopEnvironment, desktopLaunch, codexPermissions, lastTurnContext, readRegistry, ADOPTION_GRACE_MS, type LaunchCommand } from '../agents/managed/desktop-bridge.js';
import { restoreClaudeTranscript } from '../agents/managed/claude.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ManagedSession } from '../../shared/unified.js';
import { call, createApp, NO_PAGE_KEY, submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';
import { writeCodexIndex } from './codex-fixture.js';

/**
 * Wave 5 P1 (2026-11-05): one session, two front ends. The custody check reads the live-session registry for names and
 * pids only (never a *.key file), the Claude app's index and its desktop-released marker; Open in Claude app copies the
 * transcript first and starts `claude --desktop --resume <id>` (here only ever a stand-in CLI, never the real one);
 * take-back waits for a release and restores the copy after a Delete; a turn is refused at spawn and holds a lock.
 */

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
const ALIVE = new Set<number>();
const alive = (pid: number) => ALIVE.has(pid);

/** A stand-in Claude Code home: projects, the live-session registry, the app's index, Codex's sessions. */
function home() {
  const root = tmpDir('aos-bridge-'), dirs = { claudeProjects: path.join(root, 'projects'), claudeSessions: path.join(root, 'sessions'), claudeApp: path.join(root, 'claude-app'), codexSessions: path.join(root, 'codex', 'sessions') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const org = path.join(dirs.claudeApp, randomUUID(), randomUUID()); fs.mkdirSync(org, { recursive: true });
  const cwd = path.join(root, 'work'); fs.mkdirSync(cwd);
  const transcriptOf = (id: string) => path.join(dirs.claudeProjects, 'C--work', `${id}.jsonl`);
  const writeTranscript = (id: string, lines: number) => { fs.mkdirSync(path.dirname(transcriptOf(id)), { recursive: true }); fs.writeFileSync(transcriptOf(id), Array.from({ length: lines }, (_, i) => JSON.stringify({ type: 'user', sessionId: id, uuid: `u${i}`, entrypoint: 'sdk-ts' })).join('\n') + '\n'); };
  const register = (pid: number, sessionId: string, extra: Record<string, unknown> = {}) => { ALIVE.add(pid); fs.writeFileSync(path.join(dirs.claudeSessions, `${pid}.json`), JSON.stringify({ pid, sessionId, name: 'probe', cwd, kind: 'interactive', entrypoint: 'claude-desktop', messagingSocketPath: '\\\\.\\pipe\\x', ...extra })); };
  const appIndex = (id: string, archived = false) => fs.writeFileSync(path.join(org, `local_${id}.json`), JSON.stringify({ sessionId: `local_${id}`, cliSessionId: id, isArchived: archived, title: 'Adopted', lastActivityAt: Date.now(), remoteMcpServersConfig: { secret: 'NEVER-READ' } }));
  return { root, dirs, cwd, transcriptOf, writeTranscript, register, appIndex };
}
const session = (cwd: string, nativeId = randomUUID(), over: Partial<ManagedSession> = {}): ManagedSession => ({ id: randomUUID().replace(/-/g, ''), key: 'k', version: 1, provider: 'claude', title: 'Bridge probe', cwd, createdBy: 'user', kind: 'managed', binding: { nativeId, executor: 'owned-process', writer: 'unknown' }, config: { model: 'claude-haiku-5-5', policy: 'review', trustRuntime: true }, configVersion: 1, connection: 'disconnected', execution: 'finished', outcome: 'unreviewed', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...over } as ManagedSession);

describe('the custody check', () => {
  it('reads names and pids only, never a .key file, and counts an entry only while its process lives', () => {
    const h = home(), id = randomUUID();
    h.register(4101, id);
    fs.writeFileSync(path.join(h.dirs.claudeSessions, '4101.qa0123.key'), 'PEER-KEY-SECRET');
    fs.writeFileSync(path.join(h.dirs.claudeSessions, '4102.json'), JSON.stringify({ pid: 4102, sessionId: randomUUID() })); // not alive
    fs.writeFileSync(path.join(h.dirs.claudeSessions, '4103.json'), JSON.stringify({ pid: 9999, sessionId: randomUUID() })); ALIVE.add(9999); // names another pid
    const read = vi.spyOn(fs, 'readFileSync');
    const map = readRegistry(h.dirs.claudeSessions, alive);
    expect([...map.values()]).toEqual([{ pid: 4101, sessionId: id, name: 'probe' }]);
    expect(read.mock.calls.map(c => String(c[0])).filter(f => f.endsWith('.key'))).toEqual([]);
    read.mockRestore();
  });

  it('a live entry naming the session blocks Lattice Aspect; the app holding it reads as "Lives in the Claude app"', () => {
    const h = home(), id = randomUUID(), b = new DesktopBridge({ dirs: h.dirs, dataDir: path.join(h.root, 'data'), alive }), s = session(h.cwd, id);
    expect(b.heldBy(s, { ownTurn: false })).toBeUndefined();
    h.register(4201, id);
    expect(b.heldBy(s, { ownTurn: false })).toMatchObject({ holder: 'claude-code', state: 'holding', pid: 4201, blocksSend: true });
    h.appIndex(id);
    expect(() => b.assertWritable(s)).toThrow(/^Lives in the Claude app · its permissions apply\. The Claude app has this conversation open \(process 4201\)/);
    // a turn of Agentic OS's own registers too: while it runs, the entry is its own runtime's
    expect(b.heldBy(s, { ownTurn: true })).toBeUndefined();
    ALIVE.delete(4201);
    expect(() => b.assertWritable(s)).not.toThrow();
  });

  it('beginTurn re-checks at spawn and holds a lock for the turn; a lock left by a process that is gone is replaced', () => {
    const h = home(), id = randomUUID(), data = path.join(h.root, 'data'), b = new DesktopBridge({ dirs: h.dirs, dataDir: data, alive, launch: () => undefined, terminal: () => 'wt.exe' }), s = session(h.cwd, id);
    h.writeTranscript(id, 3);
    const release = b.beginTurn(s), lock = path.join(data, 'managed-desktop', 'locks', `${id}.lock`);
    expect(fs.existsSync(lock)).toBe(true);
    expect(() => b.open(s, { path: 'claude.exe', needsShell: false })).toThrow(/A turn of this agent is running here/);
    expect(() => b.beginTurn(s)).toThrow(/being opened in or taken back/);
    release(); release();
    expect(fs.existsSync(lock)).toBe(false);
    fs.writeFileSync(lock, JSON.stringify({ pid: 4301 })); // a crashed service's lock
    const again = b.beginTurn(s); again();
    ALIVE.add(4302); fs.writeFileSync(lock, JSON.stringify({ pid: 4302 })); // another live process's
    expect(() => b.beginTurn(s)).toThrow(/Another Lattice Aspect process/);
    fs.rmSync(lock);
    h.register(4303, id);
    expect(() => b.beginTurn(s)).toThrow(/Open in another Claude Code process/);
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe('Open in Claude app and take-back', () => {
  function bridge(h: ReturnType<typeof home>, at = { now: Date.now() }) {
    const launched: Array<{ command: LaunchCommand; env: NodeJS.ProcessEnv }> = [];
    const b = new DesktopBridge({ dirs: h.dirs, dataDir: path.join(h.root, 'data'), alive, now: () => at.now, terminal: () => 'C:\\Windows\\wt.exe', launch: (command, env) => { launched.push({ command, env }); } });
    return { b, launched, at };
  }

  it('copies the transcript into Lattice Aspect data before it starts `claude --desktop --resume <id>`, and then the session is the app’s', () => {
    const h = home(), id = randomUUID(), { b, launched } = bridge(h), s = session(h.cwd, id);
    h.writeTranscript(id, 16);
    const out = b.open(s, { path: 'C:\\bin\\claude.exe', needsShell: false });
    expect(out).toMatchObject({ command: `claude --desktop --resume ${id}`, via: 'windows-terminal' });
    expect(launched[0]!.command.args).toEqual(['-d', h.cwd, 'C:\\bin\\claude.exe', '--desktop', '--resume', id]);
    const copies = fs.readdirSync(path.join(h.root, 'data', 'managed-desktop', s.id));
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(h.root, 'data', 'managed-desktop', s.id, copies[0]!), 'utf8')).toBe(fs.readFileSync(h.transcriptOf(id), 'utf8'));
    expect(out.heldBy).toMatchObject({ holder: 'claude-app', state: 'open', blocksSend: true, label: 'Lives in the Claude app · its permissions apply' });
    expect(() => b.assertWritable(s)).toThrow(/Handed to the Claude app/);
    expect(() => b.takeBack(s)).toThrow(/Archive it in the Claude app first/);
    // the app adopts it and sends a turn: it holds the session
    h.appIndex(id); h.register(4401, id);
    expect(b.heldBy(s, { ownTurn: false })).toMatchObject({ state: 'holding', pid: 4401 });
  });

  it('refuses without a session, a transcript or the CLI, and never runs a value it did not check', () => {
    const h = home(), { b, launched } = bridge(h);
    expect(() => b.open(session(h.cwd, undefined as unknown as string, { binding: { executor: 'owned-process', writer: 'unknown' } }), { path: 'c', needsShell: false })).toThrow(/no Claude session yet/);
    expect(() => b.open(session(h.cwd), undefined)).toThrow(/CLI was not found/);
    expect(() => b.open(session(h.cwd), { path: 'c', needsShell: false })).toThrow(/transcript was not found/);
    expect(() => b.open({ ...session(h.cwd), provider: 'codex' }, { path: 'c', needsShell: false })).toThrow(/Only managed Claude agents/);
    expect(launched).toEqual([]);
    expect(() => desktopLaunch({ path: 'c', needsShell: false }, 'not-a-uuid & calc', h.cwd, undefined, 'win32')).toThrow(/Not a Claude session id/);
    expect(() => desktopLaunch({ path: 'c', needsShell: false }, randomUUID(), h.cwd, undefined, 'linux')).toThrow(/Windows only/);
    const id = randomUUID();
    const console = desktopLaunch({ path: 'C:\\bin\\claude.exe', needsShell: false }, id, 'C:\\Work Folder', undefined, 'win32', 'C:\\Windows\\cmd.exe');
    expect(console).toMatchObject({ file: 'C:\\Windows\\cmd.exe', via: 'console', verbatim: true, args: ['/d', '/s', '/c', `"start "Claude" /d "C:\\Work Folder" "C:\\bin\\claude.exe" "--desktop" "--resume" "${id}""`] });
    expect(desktopLaunch({ path: 'c', needsShell: false }, id, 'C:\\a;b', 'wt.exe', 'win32').via).toBe('console');
    expect(() => desktopLaunch({ path: 'c', needsShell: false }, id, 'C:\\100%', undefined, 'win32')).toThrow(/cannot carry/);
  });

  it('the launch environment has no inherited CLAUDE_* or ANTHROPIC_* variable but keeps CLAUDE_CONFIG_DIR', () => {
    const env = desktopEnvironment({ PATH: 'p', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDECODE: '1', CLAUDE_CODE_SSE_PORT: '1', ANTHROPIC_API_KEY: 'sk-x', CLAUDE_CONFIG_DIR: 'C:\\cfg', ELECTRON_RUN_AS_NODE: '1', AGENTIC_OS_CLAUDE_BIN: 'b' });
    expect(env).toEqual({ PATH: 'p', CLAUDE_CONFIG_DIR: 'C:\\cfg', AGENTIC_OS_CLAUDE_BIN: 'b' });
  });

  it('takes it back after Archive in the app, then turns run here again', () => {
    const h = home(), id = randomUUID(), { b } = bridge(h), s = session(h.cwd, id);
    h.writeTranscript(id, 16); b.open(s, { path: 'claude.exe', needsShell: false });
    h.appIndex(id); h.register(4501, id);
    fs.appendFileSync(h.transcriptOf(id), JSON.stringify({ type: 'assistant', entrypoint: 'claude-desktop', pad: 'x'.repeat(4000) }) + '\n');
    ALIVE.delete(4501); fs.rmSync(path.join(h.dirs.claudeSessions, '4501.json')); h.appIndex(id, true);
    const held = b.heldBy(s, { ownTurn: false })!;
    expect(held).toMatchObject({ state: 'released', released: { reason: 'archive', transcriptGone: false }, label: 'Archived in the Claude app · ready to take back' });
    expect(held.takeBack!.addedBytes).toBeGreaterThan(4000);
    expect(() => b.assertWritable(s)).toThrow(/ready to take back/);
    expect(b.takeBack(s)).toEqual({ restored: false, heldBy: undefined });
    expect(() => b.assertWritable(s)).not.toThrow();
    expect(() => b.takeBack(s)).toThrow(/nothing to take back/);
  });

  it('after a Delete in the app (marker, transcript removed) take-back restores Lattice Aspect’s copy, ending at its last complete record', () => {
    const h = home(), id = randomUUID(), at = { now: Date.now() }, { b } = bridge(h, at), s = session(h.cwd, id);
    h.writeTranscript(id, 16); b.open(s, { path: 'claude.exe', needsShell: false });
    h.appIndex(id);
    // the app's turn grows it; a minute later the custody check refreshes the copy
    fs.appendFileSync(h.transcriptOf(id), JSON.stringify({ type: 'assistant', entrypoint: 'claude-desktop', text: 'app ok' }) + '\n');
    at.now += 61_000; b.heldBy(s, { ownTurn: false });
    const kept = fs.readFileSync(h.transcriptOf(id), 'utf8');
    // E4: Delete writes the marker and removes the transcript
    fs.writeFileSync(path.join(path.dirname(h.transcriptOf(id)), `${id}.desktop-released.json`), JSON.stringify({ v: 1, releasedAt: new Date(at.now + 1000).toISOString(), reason: 'delete' }));
    fs.rmSync(h.transcriptOf(id));
    const held = b.heldBy(s, { ownTurn: false })!;
    expect(held).toMatchObject({ state: 'released', released: { reason: 'delete', transcriptGone: true }, label: 'Deleted in the Claude app · ready to take back' });
    expect(held.detail).toMatch(/kept a copy/);
    expect(b.takeBack(s)).toMatchObject({ restored: true });
    expect(fs.readFileSync(h.transcriptOf(id), 'utf8')).toBe(kept);
    // a marker from before the hand-over is not a release
    const other = randomUUID(), s2 = session(h.cwd, other); h.writeTranscript(other, 2);
    fs.writeFileSync(path.join(path.dirname(h.transcriptOf(other)), `${other}.desktop-released.json`), JSON.stringify({ releasedAt: new Date(at.now - 86_400_000).toISOString(), reason: 'delete' }));
    b.open(s2, { path: 'claude.exe', needsShell: false }); h.appIndex(other);
    expect(b.heldBy(s2, { ownTurn: false })!.state).toBe('open');
  });

  it('never adopted: two minutes after the hand-over with no app entry and no process, it can be taken back', () => {
    const h = home(), id = randomUUID(), at = { now: Date.now() }, { b } = bridge(h, at), s = session(h.cwd, id);
    h.writeTranscript(id, 4); b.open(s, { path: 'claude.exe', needsShell: false });
    expect(b.heldBy(s, { ownTurn: false })!.state).toBe('open');
    at.now += ADOPTION_GRACE_MS + 1000;
    expect(b.heldBy(s, { ownTurn: false })).toMatchObject({ state: 'released', released: { reason: 'not-adopted' } });
    // without any app index folder, a release by Archive cannot be seen, so it stays the app's
    fs.rmSync(h.dirs.claudeApp, { recursive: true });
    expect(b.heldBy(s, { ownTurn: false })).toMatchObject({ state: 'open' });
    expect(b.heldBy(s, { ownTurn: false })!.detail).toMatch(/list was not found/);
  });

  it('restoring never overwrites a transcript and drops a partial last record', () => {
    const dir = tmpDir('aos-restore-'), copy = path.join(dir, 'copy.jsonl'), target = path.join(dir, 'p', 'x.jsonl');
    fs.writeFileSync(copy, '{"a":1}\n{"b":2}\n{"c":');
    expect(restoreClaudeTranscript(copy, target)).toEqual({ bytes: 16 });
    expect(fs.readFileSync(target, 'utf8')).toBe('{"a":1}\n{"b":2}\n');
    expect(() => restoreClaudeTranscript(copy, target)).toThrow(/already exists/);
  });

  it.runIf(process.platform === 'win32')('end to end with a stand-in `claude` (never the real one): the command and a clean environment reach it', () => {
    const h = home(), id = randomUUID(), s = session(h.cwd, id), log = path.join(h.root, 'standin.jsonl');
    const standin = path.join(h.root, 'claude-standin.cjs');
    fs.writeFileSync(standin, `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), claudeVars: Object.keys(process.env).filter(k => /^(CLAUDE|ANTHROPIC)/i.test(k)) }) + '\\n');`);
    h.writeTranscript(id, 2);
    // the stand-in terminal runs what Windows Terminal would: the program after "-d <folder>", in that folder
    const b = new DesktopBridge({ dirs: h.dirs, dataDir: path.join(h.root, 'data'), alive, terminal: () => 'wt.exe', launch: (c, env) => { const r = spawnSync(c.args[2]!, c.args.slice(3), { cwd: c.args[1], env, windowsHide: true, timeout: 20_000 }); expect(r.status).toBe(0); } });
    const before = { ...process.env };
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop'; process.env.ANTHROPIC_API_KEY = 'sk-test-not-real';
    try { b.open(s, { path: process.execPath, prefixArgs: [standin], needsShell: false }); }
    finally { for (const k of ['CLAUDE_CODE_ENTRYPOINT', 'ANTHROPIC_API_KEY']) if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; }
    const seen = JSON.parse(fs.readFileSync(log, 'utf8').trim());
    expect(seen.argv).toEqual(['--desktop', '--resume', id]);
    expect(fs.realpathSync.native(seen.cwd)).toBe(fs.realpathSync.native(h.cwd));
    expect(seen.claudeVars).toEqual([]);
  });
});

describe('Codex: "Lives in" from turn_context', () => {
  it('a newest turn that ran after Lattice Aspect’s own shows where it ran and with which permissions; it does not block sending here', () => {
    const h = home(), id = randomUUID(), created = new Date(Date.now() - 3_600_000);
    const day = path.join(h.dirs.codexSessions, String(created.getFullYear()), String(created.getMonth() + 1).padStart(2, '0'), String(created.getDate()).padStart(2, '0'));
    fs.mkdirSync(day, { recursive: true });
    const rollout = path.join(day, `rollout-2026-11-04T10-00-00-${id}.jsonl`), ours = new Date(created.getTime() + 60_000).toISOString(), app = new Date(created.getTime() + 600_000).toISOString();
    const ctx = (at: string, sandbox: string, approval: string) => JSON.stringify({ timestamp: at, type: 'turn_context', payload: { cwd: h.cwd, model: 'gpt-6-astra', sandbox_policy: { type: sandbox }, approval_policy: approval } });
    fs.writeFileSync(rollout, [ctx(ours, 'read-only', 'on-request'), JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } })].join('\n') + '\n');
    const b = new DesktopBridge({ dirs: h.dirs, dataDir: path.join(h.root, 'data'), alive }), s = session(h.cwd, id, { provider: 'codex', createdAt: created.toISOString() });
    const ownEnd = new Date(created.getTime() + 120_000).toISOString();
    expect(b.heldBy(s, { ownTurn: false, lastOwnEnd: ownEnd })).toBeUndefined();
    fs.appendFileSync(rollout, ctx(app, 'danger-full-access', 'never') + '\n');
    expect(lastTurnContext(rollout)).toEqual({ at: app, sandbox: 'danger-full-access', approval: 'never' });
    const b2 = new DesktopBridge({ dirs: h.dirs, dataDir: path.join(h.root, 'data'), alive });
    expect(b2.heldBy(s, { ownTurn: false, lastOwnEnd: ownEnd })).toMatchObject({ holder: 'codex-other', blocksSend: false, permissions: 'full access, never asks' });
    writeCodexIndex(path.dirname(h.dirs.codexSessions), [{ id, source: 'vscode', title: 'Probe' }]);
    const b3 = new DesktopBridge({ dirs: h.dirs, dataDir: path.join(h.root, 'data'), alive }), held = b3.heldBy(s, { ownTurn: false, lastOwnEnd: ownEnd })!;
    expect(held).toMatchObject({ holder: 'codex-app', state: 'open', label: 'Lives in the Codex app · its permissions apply there' });
    expect(held.detail).toMatch(/with full access, never asks, its own permissions, not this agent’s/);
    expect(() => b3.assertWritable(s)).not.toThrow();
    expect(b3.heldBy(s, { ownTurn: true, lastOwnEnd: ownEnd })).toBeUndefined();
    expect(codexPermissions('workspace-write', 'on-request')).toBe('workspace write, asks on request');
  });
});

describe('the managed service and its routes', () => {
  /** A Claude runtime stand-in: identifies a session id and finishes when told. Never a real CLI. */
  class Runtime implements RuntimeAdapter {
    id = 'bridge-runtime'; starts: RuntimeSpec[] = []; native = randomUUID(); finishers: Array<() => void> = [];
    start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      this.starts.push(spec);
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
      sink.process?.({ pid: 700901, createdAt: '133700000000000901', executable: 'C:\\synthetic\\claude.exe' });
      // its input only after beforeSubmit, as every real adapter submits (send speed, 2026-11-12: the checks begun beside the
      // start are joined there, the bridge's custody check again among them); it finishes when told, once submitted
      const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? this.native); sink.acknowledged(`turn-${spec.actionId}`); });
      this.finishers.push(() => void submitted.then((ok) => { if (ok) { finish({ state: 'finished' }); exit(); } }));
      return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => 'fixture' };
    }
  }
  function fixture() {
    const h = testApp(); void h.ctx.rooms.stop();
    const stand = home(), runtime = new Runtime(), launched: LaunchCommand[] = [];
    let beforeSpawn: (() => void) | undefined;
    const bridge = new DesktopBridge({ dirs: stand.dirs, dataDir: h.config.dataDir, alive, terminal: () => 'wt.exe', launch: c => { launched.push(c); } });
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: runtime, codex: runtime }, bridge, checkWriter: async () => { beforeSpawn?.(); }, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
    h.ctx.agents.managed = managed;
    vi.spyOn(h.ctx.providers, 'resolve').mockImplementation(p => p === 'claude' ? { path: 'C:\\standin\\claude.exe', needsShell: false } : undefined);
    cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
    const s = managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'claude-haiku-5-5', policy: 'review', trustRuntime: true } });
    const settle = async () => { await waitFor(() => runtime.finishers.length > 0, 15_000); runtime.finishers.shift()!(); await waitFor(() => managed.get(s.id).execution === 'finished' && !(managed as any).handles.size, 15_000); };
    return { h, stand, runtime, managed, s, launched, settle, setBeforeSpawn: (fn?: () => void) => { beforeSpawn = fn; } };
  }

  it('a turn holds the lock until its runtime exits; Open waits for it; then the session is the Claude app’s and sends are refused', { timeout: 90_000 }, async () => {
    const f = fixture();
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'first' });
    await f.settle(); // a first turn has no session id to collide with yet
    const native = f.managed.get(f.s.id).binding.nativeId!;
    expect(native).toBe(f.runtime.native);
    f.stand.writeTranscript(native, 8);
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'second' });
    await waitFor(() => f.runtime.starts.length === 2, 15_000);
    const lock = path.join(f.h.config.dataDir, 'managed-desktop', 'locks', `${native}.lock`);
    expect(fs.existsSync(lock)).toBe(true);
    expect(() => f.managed.openInClaudeApp(f.s.id)).toThrow('This agent is replying here or waiting to start. Open the conversation in the Claude app when the reply is finished.');
    await f.settle();
    expect(fs.existsSync(lock)).toBe(false);
    const out = f.managed.openInClaudeApp(f.s.id);
    expect(f.launched.map(c => c.args.slice(2))).toEqual([['C:\\standin\\claude.exe', '--desktop', '--resume', native]]);
    expect(out.session.heldBy).toMatchObject({ holder: 'claude-app', state: 'open' });
    expect(f.managed.snapshot(f.s.id).session.heldBy?.label).toBe('Lives in the Claude app · its permissions apply');
    expect((f.managed.get(f.s.id) as ManagedSession).heldBy).toBeUndefined(); // never stored
    const row = f.managed.summary(f.managed.get(f.s.id));
    expect(row).toMatchObject({ send: [], app: { sessionId: `local_${native}`, current: true } });
    expect(row.sendBlockedReason).toMatch(/^Lives in the Claude app · its permissions apply\./);
    await expect(f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'from here' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.runtime.starts).toHaveLength(2);
    expect(f.h.ctx.store.readEvents().some(e => e.type === 'agent.desktop-open')).toBe(true);
    // Archive in the app, take back: the next turn resumes the same session through the adapter
    f.stand.appIndex(native, true);
    expect(f.managed.takeBack(f.s.id).session.heldBy).toBeUndefined();
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'back here' });
    await waitFor(() => f.runtime.starts.length === 3, 15_000);
    expect(f.runtime.starts[2]!.nativeId).toBe(native);
    await f.settle();
  });

  // Send speed (2026-11-12): the writer check (where this test's process takes the session) runs beside the runtime's start,
  // so the bridge's custody is checked again when the checks are joined, before input: the turn is held with nothing sent,
  // its runtime ended and its lock let go
  it('re-checks custody before input: a process that took the session while the turn\'s checks ran stops it before anything is sent', { timeout: 60_000 }, async () => {
    const f = fixture();
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'first' });
    await f.settle();
    const native = f.managed.get(f.s.id).binding.nativeId!;
    f.setBeforeSpawn(() => f.stand.register(4601, native));
    const a = await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'second' });
    await waitFor(() => ['held', 'failed'].includes(f.managed.snapshot(f.s.id).actions.find(x => x.id === a.id)!.delivery) || undefined, 15_000);
    await waitFor(() => f.managed.custody.get(f.s.id)?.state === 'released' || undefined, 15_000);
    const held = f.managed.snapshot(f.s.id).actions.find(x => x.id === a.id)!;
    expect(held).toMatchObject({ delivery: 'held', failureCode: 'CONFLICT' });
    expect(held.error).toMatch(/Open in another Claude Code process.*Nothing was sent/);
    expect(f.runtime.starts).toHaveLength(2);
    expect(f.managed.custody.get(f.s.id)).toMatchObject({ actionId: a.id, submitted: false });
    await waitFor(() => !fs.existsSync(path.join(f.h.config.dataDir, 'managed-desktop', 'locks', `${native}.lock`)) || undefined, 10_000);
  });

  it('the POST routes need the page key, the approval token and the named action in their body', { timeout: 60_000 }, async () => {
    const f = fixture(), app = createApp(f.h.ctx), page = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': f.h.ctx.orchestration.approvalToken };
    await f.managed.send(f.s.id, { idempotencyKey: randomUUID(), text: 'first' }); await f.settle();
    const native = f.managed.get(f.s.id).binding.nativeId!; f.stand.writeTranscript(native, 4);
    const url = `/api/managed/sessions/${f.s.id}/desktop/open`;
    expect((await call(app, 'POST', url, { confirm: 'open-in-claude-app' }, { origin: page.origin })).status).toBe(403);
    expect((await call(app, 'POST', url, { confirm: 'open-in-claude-app' }, { ...page, ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(app, 'POST', url, {}, page)).status).toBe(400);
    expect(f.launched).toEqual([]);
    const ok = await call(app, 'POST', url, { confirm: 'open-in-claude-app' }, page);
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ command: `claude --desktop --resume ${native}`, session: { heldBy: { holder: 'claude-app' } } });
    expect((await call(app, 'GET', '/api/managed/status')).json.sessions.find((x: ManagedSession) => x.id === f.s.id).heldBy.state).toBe('open');
    const back = `/api/managed/sessions/${f.s.id}/desktop/take-back`;
    expect((await call(app, 'POST', back, {}, page)).status).toBe(400);
    expect((await call(app, 'POST', back, { acceptContextCost: true }, page)).status).toBe(409);
    f.stand.appIndex(native, true);
    expect((await call(app, 'POST', back, { acceptContextCost: true }, page)).json).toMatchObject({ restored: false });
  });

  it('a Codex agent whose newest turn ran in the Codex app reads as living there, and still sends from here', { timeout: 60_000 }, async () => {
    const f = fixture();
    const c = f.managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'gpt-6-astra', policy: 'review', trustRuntime: true } });
    await f.managed.send(c.id, { idempotencyKey: randomUUID(), text: 'first' });
    await waitFor(() => f.runtime.finishers.length > 0, 15_000); f.runtime.finishers.shift()!();
    await waitFor(() => f.managed.get(c.id).execution === 'finished' && !(f.managed as any).handles.size, 15_000);
    const native = f.managed.get(c.id).binding.nativeId!, d = new Date(), day = path.join(f.stand.dirs.codexSessions, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, `rollout-2026-11-05T12-00-00-${native}.jsonl`), JSON.stringify({ timestamp: new Date(Date.now() + 10_000).toISOString(), type: 'turn_context', payload: { sandbox_policy: { type: 'danger-full-access' }, approval_policy: 'never' } }) + '\n');
    writeCodexIndex(path.dirname(f.stand.dirs.codexSessions), [{ id: native, source: 'vscode', title: 'In the app' }]);
    const row = f.managed.summary(f.managed.get(c.id));
    expect(row.app).toMatchObject({ sessionId: native, link: `codex://threads/${native}`, current: true });
    expect(row.send.map(o => o.mode)).toEqual(['continue']);
    expect(f.managed.snapshot(c.id).session.heldBy).toMatchObject({ holder: 'codex-app', permissions: 'full access, never asks', blocksSend: false });
  });
});
