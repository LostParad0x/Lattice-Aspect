import { createServer, request as https } from 'node:https';
import type { IncomingMessage, RequestOptions as HttpRequestOptions } from 'node:http';
import type { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OutsideWatcher } from '../orchestration/watcher-outside.js';
import { runWatcherMcp, watcherMcpUrl, type WatcherMcpRun } from '../orchestration/watcher-mcp.js';
import { namedOwnerHttpServers } from '../agents/managed/mcp-servers.js';
import { MemoryProtector, WindowsDpapi, type SecretProtector } from '../lib/dpapi.js';
import { watcherHttpsFixture } from './watcher-https-fixture.js';
import { WATCHER_WEBHOOK_PATH } from '../../shared/watchers.js';

const team = '1'.repeat(32);
const resource = 'test://status/build';
const clean: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const fn of clean.splice(0)) await fn(); });

function setup(runMcp?: typeof runWatcherMcp, protector: SecretProtector = new MemoryProtector()) {
  let t = Date.now(), pause = false, binding: string | undefined = 'first', secret = 'a3'.repeat(32);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-intake-'));
  const connection = { id: 'claude:fixture', name: 'Fixture', url: 'https://fixture.example/mcp' };
  const notify = vi.fn();
  const make = () => new OutsideWatcher({ dataDir, protector, connections: () => [connection], paused: () => pause, runMcp },
    { now: () => t, binding: id => id === team && binding ? { id: binding, scope: binding, held: false, roles: ['Builder'], window: 10_000 } : undefined, deliver: (teamId, marker, roles, events) => { notify(teamId, marker, roles, events); } });
  let sources = make();
  clean.push(() => { sources.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const arm = async () => secret = (await sources.change(team, { action: 'arm', source: 'webhook', roles: ['Builder'] }))!;
  const rotate = async () => secret = (await sources.change(team, { action: 'rotate', source: 'webhook' }))!;
  const mcp = () => sources.change(team, { action: 'arm', source: 'mcp', roles: ['Builder'], connection: sources.choices(team)[0]!.id, confirmed: true, resource });
  const post = (id = 'first', opts: { token?: string; target?: string; body?: BodyInit; headers?: Record<string, string> } = {}) =>
    sources.webhook(new Request('http://127.0.0.1:4871' + WATCHER_WEBHOOK_PATH + (opts.target ?? team), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (opts.token ?? secret), ...opts.headers },
      body: opts.body ?? JSON.stringify({ id, kind: 'ci', outcome: 'failed' }),
      // Node requires duplex for a streamed fixture request.
      ...({ duplex: 'half' } as RequestInit),
    }));
  return { get sources() { return sources; }, notify, arm, rotate, mcp, post, connection, dataDir,
    advance: (ms: number) => { t += ms; }, pause: () => { pause = true; }, resume: () => { pause = false; },
    removeWatcher: () => { binding = undefined; sources.reconcileTeam(team); },
    restart: () => { sources.stop(); sources = make(); sources.start(); },
  };
}

describe('Watcher outside admission', () => {
  it('only exposes a named connection from the same owner configuration and refuses ambiguous catalog names', () => {
    const { dataDir } = setup();
    const sources = { claude: path.join(dataDir, 'claude.json'), codex: path.join(dataDir, 'codex.toml'), antigravity: path.join(dataDir, 'agy.json') };
    fs.writeFileSync(sources.claude, JSON.stringify({ mcpServers: {
      tracker: { type: 'http', url: 'https://tracker.example/mcp' },
      secured: { type: 'http', url: 'https://secured.example/mcp', headers: { Authorization: 'fixture only' } },
      oauth: { type: 'http', url: 'https://oauth.example/mcp', oauth: { clientId: 'fixture-only' } },
      discovered: { type: 'http', url: 'https://discovered.example/mcp' },
    } }));
    fs.writeFileSync(sources.codex, '[mcp_servers.tracker]\nurl = "https://codex.example/mcp"\n');
    const chosen = (runtime: string) => namedOwnerHttpServers(sources, new Map([['tracker', new Set([runtime])], ['secured', new Set([runtime])], ['oauth', new Set([runtime])]]));
    expect(chosen('claude').filter(x => !x.unavailable).map(x => x.id)).toEqual(['claude:tracker']);
    expect(chosen('claude').filter(x => x.unavailable).map(x => x.id)).toEqual(['claude:secured', 'claude:oauth']);
    expect(chosen('codex').map(x => x.id)).toEqual(['codex:tracker']);
    expect(chosen('local').filter(x => !x.unavailable)).toEqual([]);
  });

  it('isolates teams, rejects oversized, compressed and malformed requests, deduplicates and enforces the rate across a rotation', async () => {
    const f = setup();
    expect(f.sources.status(team, 'webhook').state).toBe('off');
    expect((await f.post()).status).toBe(403);
    await expect(f.sources.change(team, { action: 'arm', source: 'webhook', roles: ['Invented'] })).rejects.toThrow(/current teammate role/);
    const original = await f.arm();
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect((await f.post('first', { target: '2'.repeat(32) })).status).toBe(403);
    expect((await f.post('first', { headers: { 'content-encoding': 'gzip' } })).status).toBe(415);
    expect((await f.post('first', { body: ' '.repeat(1025) })).status).toBe(413);
    expect((await f.post('first', { body: '{' })).status).toBe(400);
    expect((await f.post()).status).toBe(202);
    expect((await f.post()).status).toBe(202);
    for (let i = 0; i < 5; i++) expect((await f.post('event-' + i)).status).toBe(202);
    expect((await f.post('seventh')).status).toBe(429);
    const replacement = await f.rotate();
    expect(replacement).not.toBe(original);
    expect((await f.post('seventh', { token: original })).status).toBe(403);
    expect((await f.post('seventh', { token: replacement })).status).toBe(429);
    const keys = fs.readdirSync(path.join(f.dataDir, 'watchers')).filter(file => file.endsWith('-webhook.json'));
    expect(keys).toHaveLength(1);
    const saved = fs.readFileSync(path.join(f.dataDir, 'watchers', keys[0]!), 'utf8');
    expect(saved).not.toContain(replacement);
    f.advance(60_001);
    expect((await f.post('seventh', { token: replacement })).status).toBe(202);
    expect(f.notify).toHaveBeenCalledTimes(2); // the five queued before rotation were discarded
    f.removeWatcher();
    expect((await f.post('next', { token: replacement })).status).toBe(403);
    expect(fs.readdirSync(path.join(f.dataDir, 'watchers')).filter(file => file.endsWith('-webhook.json'))).toEqual([]);
  });

  it('enforces attempts and body concurrency globally, without letting failures block valid callers, and limits slow-body reads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = setup();
    await f.arm();
    const reads = Array.from({ length: 4 }, (_, i) => f.post(String(i), { body: new ReadableStream() }));
    expect((await f.post('overload')).status).toBe(429);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await Promise.all(reads)).map(r => r.status)).toEqual([408, 408, 408, 408]);
    for (let i = 0; i < 60; i++) expect((await f.post('unauthenticated', { token: 'invalid' })).status).toBe(403);
    expect((await f.post('unauthenticated', { token: 'invalid' })).status).toBe(429);
    expect((await f.post('right-credential')).status).toBe(202);
    expect(f.notify).toHaveBeenCalledOnce();
  });

  it('groups for at least a minute and persists the armed state and timestamps across restart', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = setup();
    await f.arm();
    expect((await f.post()).status).toBe(202);
    expect((await f.post('second')).status).toBe(202);
    f.advance(59_000);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(f.notify).toHaveBeenCalledTimes(1);
    f.advance(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.notify).toHaveBeenCalledTimes(2);
    const before = f.sources.status(team, 'webhook');
    expect(before).toMatchObject({ state: 'armed', armedAt: expect.any(String), lastEventAt: expect.any(String) });
    f.advance(30 * 60 * 60_000);
    f.restart();
    await vi.waitFor(() => expect(f.sources.status(team, 'webhook')).toEqual(before));
    expect((await f.post('after-restart')).status).toBe(202);
    await f.sources.change(team, { source: 'webhook', action: 'stop' });
    expect((await f.post('after-off')).status).toBe(403);
    f.restart();
    expect(f.sources.status(team, 'webhook').state).toBe('off');
    expect(fs.readdirSync(path.join(f.dataDir, 'watchers')).filter(file => file.endsWith('-webhook.json'))).toEqual([]);
  });

  it('enforces the rolling hourly intake across bursts and manual re-arms', async () => {
    const f = setup();
    await f.arm();
    for (let minute = 0; minute < 10; minute++) {
      for (let n = 0; n < 6; n++) expect((await f.post(minute + '-' + n)).status).toBe(202);
      f.advance(60_000);
    }
    await f.rotate();
    expect((await f.post('over-hour')).status).toBe(429);
    f.advance(50 * 60_000);
    expect((await f.post('after-hour')).status).toBe(202);
  });

  it('allows only a named confirmed subscription and aborts on endpoint change or pause', async () => {
    let client!: WatcherMcpRun;
    const run = vi.fn(async (next: WatcherMcpRun) => {
      client = next;
      await new Promise<void>(resolve => next.signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const f = setup(run);
    const original = f.sources.choices(team)[0]!;
    expect(original).toMatchObject({ name: 'Fixture', origin: 'https://fixture.example' });
    expect(original.id).toMatch(/^claude:fixture:[a-f0-9]{64}$/);
    expect(f.sources.choices('2'.repeat(32))).toEqual([]);
    await expect(f.sources.change(team, { action: 'arm', source: 'mcp', roles: ['Builder'], connection: 'mcp:unlisted', resource, confirmed: true })).rejects.toThrow(/eligible/);
    expect(run).not.toHaveBeenCalled();
    await f.mcp();
    client.updated();
    expect(f.notify).not.toHaveBeenCalled();
    client.ready();
    client.updated();
    expect(f.notify.mock.lastCall?.[3]).toBe('Selected resource changed');
    f.connection.url = 'https://other.example/mcp';
    f.sources.reconcile();
    expect(client.signal.aborted).toBe(true);
    expect(f.sources.status(team, 'mcp').state).toBe('blocked');
    expect(run).toHaveBeenCalledTimes(1);
    client.updated();
    expect(f.notify).toHaveBeenCalledTimes(1);
    await f.sources.change(team, { action: 'stop', source: 'mcp' });
    await expect(f.sources.change(team, { action: 'arm', source: 'mcp', roles: ['Builder'], connection: original.id, confirmed: true, resource })).rejects.toThrow(/refresh/);
    await f.mcp();
    f.pause();
    f.sources.reconcile();
    expect(client.signal.aborted).toBe(true);
  });

  it.runIf(process.platform === 'win32')('round-trips a fixture-only generated secret through real Windows DPAPI', async () => {
    const f = setup(undefined, new WindowsDpapi('watcher-review-test-fixture'));
    const secret = await f.arm();
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    const key = fs.readdirSync(path.join(f.dataDir, 'watchers')).find(name => name.endsWith('-webhook.json'))!;
    const stored = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'watchers', key), 'utf8'));
    expect(stored).toMatchObject({ protector: 'windows-dpapi' });
    expect(JSON.stringify(stored)).not.toContain(secret);
    f.restart();
    await vi.waitFor(() => expect(f.sources.status(team, 'webhook').state).toBe('armed'), { timeout: 10_000 });
    expect((await f.post('dpapi')).status).toBe(202);
    await f.sources.change(team, { source: 'webhook', action: 'stop' });
    expect(fs.existsSync(path.join(f.dataDir, 'watchers', key))).toBe(false);
  }, 30_000);

  it('an armed MCP source reconnects after restart and a global pause without an owner re-arm', async () => {
    const clients: WatcherMcpRun[] = [];
    const run = vi.fn(async (next: WatcherMcpRun) => {
      clients.push(next); next.ready();
      if (!next.signal.aborted) await new Promise<void>(resolve => next.signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const f = setup(run);
    await f.mcp();
    await vi.waitFor(() => expect(f.sources.status(team, 'mcp').state).toBe('armed'));
    const since = f.sources.status(team, 'mcp').armedAt;
    f.restart();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(clients[0]!.signal.aborted).toBe(true);
    expect(f.sources.status(team, 'mcp')).toMatchObject({ state: 'armed', armedAt: since });
    f.pause(); f.sources.reconcile();
    expect(clients[1]!.signal.aborted).toBe(true);
    expect(f.sources.status(team, 'mcp')).toMatchObject({ state: 'paused', armedAt: since });
    f.resume(); f.sources.reconcile();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    expect(f.sources.status(team, 'mcp')).toMatchObject({ state: 'armed', armedAt: since });
  });

  it('renews all three retries after 60 seconds in each healthy six-hour session', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sixHours = 6 * 60 * 60_000;
    const run = vi.fn(async (client: WatcherMcpRun) => {
      client.ready();
      await new Promise<void>(resolve => {
        const end = setTimeout(resolve, sixHours);
        client.signal.addEventListener('abort', () => { clearTimeout(end); resolve(); }, { once: true });
      });
    });
    const f = setup(run);
    const advance = async (ms: number) => { f.advance(ms); await vi.advanceTimersByTimeAsync(ms); };
    const saved = () => JSON.parse(fs.readFileSync(path.join(f.dataDir, 'watchers', 'outside.json'), 'utf8')).sources[team + ':mcp'].mcp;
    await f.mcp();
    await advance(0);
    for (let i = 0; i <= 5; i++) {
      expect(f.sources.status(team, 'mcp').state).toBe('armed');
      await advance(59_999);
      if (i) expect(saved()).toMatchObject({ failures: 1, lastFailure: expect.any(String), retryAt: expect.any(Number) });
      await advance(1);
      expect(saved()).toEqual({ selection: expect.any(String), resource, failures: 0 });
      if (i === 5) break;
      await advance(sixHours - 60_000);
      expect(f.sources.status(team, 'mcp')).toMatchObject({ state: 'reconnecting', detail: expect.stringContaining('Reconnect 1 of 3') });
      await advance(5000);
      expect(run).toHaveBeenCalledTimes(i + 2);
    }
    expect(f.sources.status(team, 'mcp').state).toBe('armed');
  });

  it('blocks after three immediate stream drops with only three settings writes after arming', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = vi.fn(async (client: WatcherMcpRun) => { client.ready(); });
    const f = setup(run);
    const file = path.join(f.dataDir, 'watchers', 'outside.json');
    const advance = async (ms: number) => { f.advance(ms); await vi.advanceTimersByTimeAsync(ms); };
    const commits = vi.spyOn(fs, 'renameSync');
    const writes = () => commits.mock.calls.filter(([, target]) => target === file).length;
    try {
      await f.mcp();
      await advance(0);
      expect(run).toHaveBeenCalledTimes(1);
      expect(writes()).toBe(2); // Arm, then record the first drop.
      await advance(5000);
      expect(run).toHaveBeenCalledTimes(2);
      expect(writes()).toBe(3);
      f.restart();
      await advance(15_000);
      expect(run).toHaveBeenCalledTimes(3);
      expect(f.sources.status(team, 'mcp')).toMatchObject({ state: 'blocked', detail: expect.stringContaining('Three MCP streams in a row') });
      f.restart();
      await advance(580_000);
      expect(f.sources.status(team, 'mcp').state).toBe('blocked');
      expect(run).toHaveBeenCalledTimes(3);
      expect(writes()).toBe(4); // Arm, two retry schedules, and the final block.
    } finally { commits.mockRestore(); }
  });

  it('blocks invalid saved resource URIs for this source without affecting the webhook', async () => {
    const run = vi.fn(async () => {});
    const f = setup(run);
    await f.arm();
    await f.mcp();
    await vi.waitFor(() => expect(f.sources.status(team, 'mcp').state).toBe('reconnecting'));
    const file = path.join(f.dataDir, 'watchers', 'outside.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const invalid of ['file:///C:/x@y', 'test://site/x%40y', 'test://site/x?q=1', 'missing-scheme']) {
      saved.sources[team + ':mcp'].mcp.resource = invalid;
      fs.writeFileSync(file, JSON.stringify(saved));
      f.restart();
      expect(f.sources.status(team, 'mcp')).toMatchObject({ state: 'blocked', armedAt: expect.any(String), detail: expect.stringContaining('resource URI is invalid') });
      await expect(f.sources.change(team, { source: 'mcp', action: 'retry' })).rejects.toThrow('resource URI is invalid');
      expect(run).toHaveBeenCalledOnce();
    }
    await vi.waitFor(() => expect(f.sources.status(team, 'webhook').state).toBe('armed'));
    expect((await f.post()).status).toBe(202);
    await f.sources.change(team, { source: 'mcp', action: 'stop' });
    expect(f.sources.status(team, 'mcp').state).toBe('off');
  });

  it('turns both sources off during a settings save failure and keeps them off across restart', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let client!: WatcherMcpRun;
    const run = vi.fn(async (next: WatcherMcpRun) => {
      client = next;
      client.ready();
      await new Promise<void>(resolve => next.signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const f = setup(run);
    const oldSecret = await f.arm();
    await f.mcp();
    expect(f.sources.status(team, 'mcp').state).toBe('armed');
    expect((await f.post()).status).toBe(202);
    expect((await f.post('pending')).status).toBe(202);
    const dir = path.join(f.dataDir, 'watchers'), file = path.join(dir, 'outside.json');
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === file) throw new Error('stand-in locked settings file');
      rename(from, to);
    });
    try {
      await f.post('save-fails');
      expect(client.signal.aborted).toBe(true);
      for (const source of ['webhook', 'mcp'] as const) {
        expect(f.sources.status(team, source)).toMatchObject({ state: 'blocked', armedAt: expect.any(String) });
        await f.sources.change(team, { source, action: 'stop' });
        expect(f.sources.status(team, source).state).toBe('off');
      }
      expect(fs.readdirSync(dir).filter(name => name.endsWith('-webhook.json'))).toEqual([]);
      f.restart();
      expect(f.sources.status(team, 'mcp').state).toBe('off');
      expect(f.sources.status(team, 'webhook').state).toBe('off');
      expect((await f.post('revoked')).status).toBe(403);
      f.advance(90_000);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(run).toHaveBeenCalledOnce();
      expect(f.notify).toHaveBeenCalledOnce();
    } finally { spy.mockRestore(); }
    await f.arm();
    await f.mcp();
    f.restart();
    await vi.waitFor(() => expect(f.sources.status(team, 'webhook').state).toBe('armed'));
    expect((await f.post('revoked', { token: oldSecret })).status).toBe(403);
    expect((await f.post('rearmed')).status).toBe(202);
    expect(f.sources.status(team, 'mcp').state).toBe('armed');
  });

  it('warns and refuses to claim Turn off was saved if settings could not be read at startup', async () => {
    const run = vi.fn(async (client: WatcherMcpRun) => {
      client.ready();
      await new Promise<void>(resolve => client.signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const f = setup(run);
    await f.mcp();
    const file = path.join(f.dataDir, 'watchers', 'outside.json');
    const read = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((target, options) => {
      if (target === file) throw Object.assign(new Error('stand-in locked settings file'), { code: 'EBUSY' });
      return read(target, options);
    });
    try {
      f.restart();
      expect(f.sources.status(team, 'mcp')).toMatchObject({ state: 'blocked', detail: expect.stringContaining('may resume') });
      await expect(f.sources.change(team, { source: 'mcp', action: 'stop' })).rejects.toThrow(/Turn off could not be saved.*may resume/);
      expect(run).toHaveBeenCalledOnce();
    } finally { spy.mockRestore(); }
    f.restart();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(f.sources.status(team, 'mcp').state).toBe('armed');
    await f.sources.change(team, { source: 'mcp', action: 'stop' });
    f.restart();
    expect(f.sources.status(team, 'mcp').state).toBe('off');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('reconnects exactly three times during one outage, remembers the stopped state on restart, and resumes only on Retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = vi.fn(async () => { throw new Error('stand-in disconnect'); });
    const f = setup(run);
    await f.mcp();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    for (const [index, delay] of [5000, 15_000, 30_000].entries()) {
      expect(f.sources.status(team, 'mcp').state).toBe('reconnecting');
      f.advance(delay);
      await vi.advanceTimersByTimeAsync(delay);
      expect(run).toHaveBeenCalledTimes(index + 2);
    }
    expect(f.sources.status(team, 'mcp')).toMatchObject({ state: 'blocked', detail: expect.stringContaining('Three retries') });
    f.restart();
    f.advance(90_000);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(run).toHaveBeenCalledTimes(4);
    await f.sources.change(team, { action: 'retry', source: 'mcp' });
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(5);
  });
});

async function standInMcp(mode: 'normal' | 'redirect' | 'oauth' = 'normal') {
  const calls: Array<{ message: Record<string, unknown>; headers: IncomingMessage['headers'] }> = [];
  let send: (data: string) => void = () => { throw Error('Stand-in stream is not open'); };
  let closed = false;
  const pins: string[] = [];
  const server = createServer(watcherHttpsFixture, async (req, res) => {
    if (mode !== 'normal') {
      calls.push({ message: {}, headers: req.headers });
      res.writeHead(mode === 'redirect' ? 302 : 401, mode === 'redirect' ? { location: 'https://outside.invalid/mcp' } : { 'www-authenticate': 'Bearer' });
      res.end(); return;
    }
    if (req.method === 'GET') {
      calls.push({ message: {}, headers: req.headers });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      send = data => { res.write(data); };
      res.on('close', () => { closed = true; });
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    calls.push({ message, headers: req.headers });
    if (message.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json', ...(message.method === 'initialize' ? { 'mcp-session-id': 'fixture-session' } : {}) });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: message.method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { resources: { subscribe: true } } } : {} }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  clean.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const requester = (trusted = true) => ((url: URL, options: HttpRequestOptions, listener: (res: IncomingMessage) => void) => {
    // Exercise production lookup and preserve its TLS options. Translate the asserted address to this isolated listener.
    return https({ ...options, ca: trusted ? watcherHttpsFixture.cert : undefined, hostname: url.hostname, servername: url.hostname,
      port: (server.address() as AddressInfo).port, path: url.pathname, lookup: (host, opts, cb) => {
        options.lookup!(host, opts, (error, address, family) => {
          if (error || address !== publicAddress.address || family !== 4) { cb(new Error('Unexpected pin'), '', 4); return; }
          pins.push(address);
          cb(null, '127.0.0.1', 4);
        });
      },
    }, listener);
  }) as typeof httpsRequest;
  return { calls, pins, send: (data: string) => send(data), closed: () => closed, request: requester(), untrusted: requester(false) };
}
const endpoint = new URL('https://fixture.example/mcp');
const publicAddress = { address: '93.184.216.34', family: 4 };
const event = (p: object) => 'data: ' + JSON.stringify({ jsonrpc: '2.0', ...p }) + '\r\n\r\n';

describe('Watcher MCP client with a stand-in server', () => {
  it('sends only protocol setup, exact subscription and the session stream GET', async () => {
    const server = await standInMcp(), controller = new AbortController();
    const ready = vi.fn(), updated = vi.fn();
    const completion = runWatcherMcp({ url: endpoint, resource, signal: controller.signal, ready, updated }, { resolve: async () => [publicAddress], request: server.request });
    const outcome = completion.catch(() => undefined);
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    server.send(event({ method: 'notifications/resources/updated', params: { uri: resource + '/other' } }));
    server.send(event({ id: 9, method: 'sampling/createMessage', params: {} }));
    const valid = event({ method: 'notifications/resources/updated', params: { uri: resource, text: 'invented payload' } });
    server.send(valid.slice(0, -3));
    server.send(valid.slice(-3));
    await vi.waitFor(() => expect(updated).toHaveBeenCalledOnce());
    expect(server.pins).toEqual(Array(4).fill(publicAddress.address));
    expect(server.calls.map(c => c.message.method)).toEqual(['initialize', 'notifications/initialized', 'resources/subscribe', undefined]);
    expect(server.calls[2]!.message.params).toEqual({ uri: resource });
    expect(server.calls.every(c => !c.headers.authorization && !c.headers.cookie)).toBe(true);
    controller.abort();
    await outcome;
    await vi.waitFor(() => expect(server.closed()).toBe(true));
  });

  it('refuses an untrusted certificate before HTTP, refuses redirects, and treats OAuth as terminal', async () => {
    const server = await standInMcp('redirect'), oauth = await standInMcp('oauth');
    const run = { url: endpoint, resource, signal: new AbortController().signal, ready: vi.fn(), updated: vi.fn() };
    const resolve = async () => [publicAddress];
    await expect(runWatcherMcp(run, { resolve, request: server.untrusted })).rejects.toThrow(/certificate/i);
    expect(server.calls).toHaveLength(0);
    await expect(runWatcherMcp(run, { resolve, request: server.request })).rejects.toThrow();
    expect(server.calls).toHaveLength(1);
    await expect(runWatcherMcp(run, { resolve, request: oauth.request })).rejects.toMatchObject({ terminal: true, message: expect.stringContaining('sign-in') });
    expect(oauth.calls).toHaveLength(1);
    expect(run.ready).not.toHaveBeenCalled();
  });

  it.each(['::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '100.64.0.1', '0.0.0.0', '169.254.169.254', 'fd00:ec2::254'])('refuses special-use DNS address %s before TLS', async address => {
    const request = vi.fn();
    await expect(runWatcherMcp({ url: endpoint, resource, signal: new AbortController().signal, ready() {}, updated() {} },
      { resolve: async () => [{ address, family: address.includes(':') ? 6 : 4 }], request })).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects mixed public/private DNS before HTTP and ends an oversized event', async () => {
    expect(watcherMcpUrl('https://ignored:password@fixture.example/mcp')).toBeUndefined();
    expect(watcherMcpUrl('https://127.0.0.1/mcp')).toBeUndefined();
    expect(watcherMcpUrl('https://fixture.example/mcp?token=hidden')).toBeUndefined();
    const request = vi.fn();
    const run = { url: endpoint, resource, signal: new AbortController().signal, ready: vi.fn(), updated: vi.fn() };
    await expect(runWatcherMcp(run, { resolve: async () => [publicAddress, { address: '127.0.0.1', family: 4 }], request })).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    const server = await standInMcp();
    const completion = runWatcherMcp(run, { resolve: async () => [publicAddress], request: server.request });
    const failure = expect(completion).rejects.toThrow();
    await vi.waitFor(() => expect(run.ready).toHaveBeenCalledOnce());
    server.send('data: ' + 'a'.repeat(16 * 1024));
    await failure;
    expect(run.updated).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(server.closed()).toBe(true));
  });

  it('enforces a total byte budget even when individual frames fit', async () => {
    const server = await standInMcp();
    const ready = vi.fn(), updated = vi.fn();
    const complete = runWatcherMcp({ url: endpoint, resource, signal: new AbortController().signal, ready, updated }, { resolve: async () => [publicAddress], request: server.request });
    const failure = expect(complete).rejects.toThrow();
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    server.send((':' + 'x'.repeat(1023) + '\n\n').repeat(257));
    await failure;
    expect(updated).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(server.closed()).toBe(true));
  });
});
