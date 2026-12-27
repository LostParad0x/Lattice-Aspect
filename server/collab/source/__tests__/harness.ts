import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import { EngineClient } from '../../engine-client.js';
import { bindingService, type BindingServiceOptions } from '../../engine/binding-service.js';
import { EngineHost, type EngineChannel } from '../../engine/host.js';
import { roomService } from '../../room/engine.js';
import { sourceService, type SourceServiceOptions } from '../engine.js';
import { quietNearby, withTimeout, type Caps, type Device } from '../../binding/__tests__/harness.js';

/**
 * In-process engines for package 4D's tests: the real engine host with the real binding, the room's service and the source
 * service, in ENGINE_SERVICES' order, over an in-memory IPC channel that copies each message through JSON, with the
 * service's real client on the other end (the room harness's shape, package 3B). Plus real temporary Git checkouts.
 *
 * Caps every file that uses this states and keeps: at most the libp2p nodes its `Caps` allows, engines on 127.0.0.1 only,
 * nearby discovery a stand-in that sends nothing, every engine stopped in afterEach through `stopAll` with its own limit;
 * every git run here is one bounded child process (execFileSync with fixed arguments and a 30 s limit).
 */

const live = new Set<SourceTestEngine>();

export class SourceTestEngine {
  private constructor(readonly name: string, readonly root: string, private readonly caps: Caps, readonly host: EngineHost, readonly client: EngineClient, private readonly binding: ReturnType<typeof bindingService>, readonly events: CollabEvent[], readonly logs: string[]) {}

  static async start(name: string, root: string, caps: Caps, options: { binding?: Partial<BindingServiceOptions>; source?: SourceServiceOptions } = {}): Promise<SourceTestEngine> {
    const toHost = new Set<(raw: unknown) => void>();
    const events: CollabEvent[] = [], logs: string[] = [];
    const client = new EngineClient({
      send: (message, callback) => {
        const copy = JSON.parse(JSON.stringify(message)) as unknown;
        setImmediate(() => { for (const fn of toHost) fn(copy); callback?.(null); });
        return true;
      },
    }, { onEvent: (e) => { events.push(e); } });
    const channel: EngineChannel = {
      send: async (message) => { const copy = JSON.parse(JSON.stringify(message)) as unknown; setImmediate(() => client.receive(copy)); },
      onMessage: (fn) => { toHost.add(fn); },
      onDisconnect: () => {},
      disconnect: () => {},
    };
    const binding = bindingService({
      root, tickMs: 100, nearby: quietNearby, eventFlushMs: 20,
      sessionLimits: { dialBackoffMs: 200, dialBackoffMaxMs: 1_500, stallMs: 2_000 },
      reconnect: { baseMs: 100, maxMs: 1_000, maxAttempts: 30 },
      muxLimits: { openDeadlineMs: 5_000 },
      log: (line) => logs.push(line),
      ...options.binding,
    });
    const room = roomService({ tickMs: 100, eventFlushMs: 20, log: (line) => logs.push(line) });
    const source = sourceService({ tickMs: 100, eventFlushMs: 20, log: (line) => logs.push(line), ...options.source });
    const host = new EngineHost({ channel, build: 'test', services: [() => binding, () => room, () => source], exit: () => {}, shutdownMs: 3_000 });
    host.boot();
    const engine = new SourceTestEngine(name, root, caps, host, client, binding, events, logs);
    live.add(engine);
    await client.request('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'test', heartbeatMs: 60_000 }, 10_000);
    return engine;
  }

  request<O extends CollabOp>(op: O, body: CollabBody<O>, ms = 60_000): Promise<CollabResult<O>> {
    return this.client.request(op, body, ms);
  }

  async ok<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<Extract<CollabResult<O>, { ok: true }>> {
    const r = await this.request(op, body, ms) as { ok?: boolean; code?: string; message?: string };
    if (r.ok !== true) throw new Error(`${this.name} ${op} refused: ${r.code} ${r.message}`);
    return r as Extract<CollabResult<O>, { ok: true }>;
  }

  /** The refusal an op answered (the test fails when it was done). */
  async refused<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<{ code: string; message: string; conflicts?: unknown[] }> {
    const r = await this.request(op, body, ms) as { ok?: boolean; code?: string; message?: string; conflicts?: unknown[] };
    if (r.ok !== false) throw new Error(`${this.name} ${op} was done, a refusal was expected`);
    return r as { code: string; message: string; conflicts?: unknown[] };
  }

  async provide(device: Device): Promise<CollabResult<'identity.provide'>> {
    if (!(this.binding.engine as { node: unknown }).node) this.caps.node(`${this.name}'s peer node`);
    return this.request('identity.provide', device.provide);
  }

  async stop(): Promise<void> {
    if (!live.delete(this)) return;
    await withTimeout(this.host.shutdown('test over', 0), 8_000, `stopping ${this.name}`).catch(() => undefined);
  }
}

export async function stopAll(): Promise<void> {
  await Promise.allSettled([...live].map((e) => e.stop()));
}

// ---------------------------------------------------------------- real Git checkouts

/** One git run in a test: fixed arguments, no shell, 30 s at most, a fixed identity, no hooks, no inherited GIT_ variables. */
export function g(cwd: string, args: string[], input?: string | Buffer, extra: Record<string, string> = {}): string {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^GIT_/i.test(k)) env[k] = v;
  Object.assign(env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid', GIT_TERMINAL_PROMPT: '0' }, extra);
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgSign=false', '-c', `core.hooksPath=${path.join(os.tmpdir(), 'no-hooks-4d')}`, ...args], { cwd, env, timeout: 30_000, input, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }).toString('utf8').trim();
}

/** A temporary folder for this file's checkouts. */
export const tempDir = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `collab-4d-${name}-`));

/**
 * Two compatible checkouts, as two people who cloned one repository: an origin with a first commit (text files and a
 * small binary), cloned into `a` and `b`. Returns the folders and the first commit.
 */
export function twoCheckouts(name: string): { origin: string; a: string; b: string; first: string } {
  const base = tempDir(name);
  const seed = path.join(base, 'seed');
  fs.mkdirSync(seed);
  g(seed, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(seed, 'README.md'), '# Harbour\n\nA field guide.\n');
  fs.mkdirSync(path.join(seed, 'src'));
  fs.writeFileSync(path.join(seed, 'src', 'tides.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\n');
  fs.writeFileSync(path.join(seed, 'src', 'old-name.txt'), 'kept across a rename\n'.repeat(20));
  fs.writeFileSync(path.join(seed, 'logo.bin'), Buffer.from([0, 1, 2, 3, 255, 254, 0, 0, 7]));
  g(seed, ['add', '-A']);
  g(seed, ['commit', '-q', '-m', 'first']);
  const first = g(seed, ['rev-parse', 'HEAD']);
  const origin = path.join(base, 'origin.git');
  g(base, ['clone', '-q', '--bare', seed, origin]);
  const a = path.join(base, 'a'), b = path.join(base, 'b');
  g(base, ['clone', '-q', origin, a]);
  g(base, ['clone', '-q', origin, b]);
  return { origin, a, b, first };
}

/** Commits the given files (path → text, or null to delete) on a new branch from `from`, and switches back. */
export function branchWith(dir: string, branch: string, from: string, files: Record<string, string | Buffer | null>, message = branch): string {
  const back = g(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  g(dir, ['checkout', '-q', '-b', branch, from]);
  for (const [p, content] of Object.entries(files)) {
    const full = path.join(dir, ...p.split('/'));
    if (content === null) g(dir, ['rm', '-q', '--', p]);
    else { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content); g(dir, ['add', '--', p]); }
  }
  g(dir, ['commit', '-q', '-m', message]);
  const tip = g(dir, ['rev-parse', 'HEAD']);
  g(dir, ['checkout', '-q', back]);
  return tip;
}

/**
 * A branch whose commit has the given entries added to `from`'s tree through Git's plumbing in a temporary index, so a
 * tree a Windows working tree could not hold (two names differing in case, a reserved name, a link, a submodule) can be
 * made for a test. Nothing in the working tree or the person's index changes.
 */
export function plumbBranch(dir: string, branch: string, from: string, entries: Array<{ path: string; mode: string; content?: string; oid?: string }>): string {
  const index = path.join(tempDir('index'), 'index');
  const env = { GIT_INDEX_FILE: index };
  g(dir, ['read-tree', from], undefined, env);
  for (const e of entries) {
    const id = e.oid ?? g(dir, ['hash-object', '-w', '--stdin'], e.content ?? '');
    // Git on Windows refuses such names in its own index (core.protectNTFS); another machine's tree can still hold them
    g(dir, ['-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', `${e.mode},${id},${e.path}`], undefined, env);
  }
  const tree = g(dir, ['write-tree'], undefined, env);
  const commit = g(dir, ['commit-tree', tree, '-p', from, '-m', branch]);
  g(dir, ['update-ref', `refs/heads/${branch}`, commit]);
  return commit;
}

export async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
