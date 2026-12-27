import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { hostTools, type HostTool } from '../agents/managed/host-tools.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { TOOL_BRIDGE_NAME, TURN_TOOLS_HEADER, TurnToolRegistry, bridgePerTurn, takesToolBridge } from '../agents/managed/turn-tools.js';
import { NO_TURN, registerTurnToolRoutes } from '../agents/managed/turn-tool-routes.js';
import { bridgeSettings, endReason, IDLE_MS, idleLimit, processAlive, TURN_TOOLS_IDLE_ENV, TURN_TOOLS_TOKEN_ENV, TURN_TOOLS_URL_ENV, type TurnState } from '../agents/managed/tools-bridge.js';
import { vaultToolsFor } from '../vault/agent-tools.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { call, NO_PAGE_KEY, submitLikeARuntime, testApp, waitFor } from './helpers.js';
import { StandIns } from './stand-in-ends.js';

// The tool bridge (agents/managed/turn-tools.ts, turn-tool-routes.ts, tools-bridge.ts): how a runtime with no channel of
// its own reaches a turn's Agentic OS tools. A disposable app, a temporary vault and a stand-in runtime; no real agent CLI
// is started. The one process started here is the bridge itself, with a time limit, ended in cleanup.
const cleanup: Array<() => unknown> = [];
const stands = new StandIns();
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next cleanup still runs */ } } });

const REPO = path.resolve(__dirname, '..', '..');
const freePort = async () => { const s = net.createServer(); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); const port = (s.address() as net.AddressInfo).port; await new Promise<void>((r) => s.close(() => r())); return port; };
const echo = (label: string): HostTool => ({ name: `echo_${label}`, description: `Echo for ${label}`, input: z.object({ text: z.string().max(100).describe('What to echo') }) as z.ZodObject, run: (args: { text: string }, ctx) => `${label} heard ${args.text} as ${ctx.callId}` }) as unknown as HostTool;
const fakeToken = () => randomBytes(32).toString('hex');

describe('the registry', () => {
  it('one secret per session, the same while the service runs, never shown', () => {
    const r = new TurnToolRegistry();
    const a = r.open('session-a'), b = r.open('session-b');
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(r.open('session-a')).toBe(a);
    expect(b).not.toBe(a);
    expect(r.resolve(a)).toEqual({ sessionId: 'session-a' });
    expect(r.resolve(b)).toEqual({ sessionId: 'session-b' });
    for (const bad of [fakeToken(), a.toUpperCase(), a.slice(1), `${a}0`, '', undefined, 42, null]) expect(r.resolve(bad), String(bad)).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(a);
    expect(JSON.stringify({ r })).toBe('{"r":{"sessions":2}}');
  });

  it('holds the running turn until that turn ends; a late end of an earlier turn clears nothing; close forgets', () => {
    const r = new TurnToolRegistry(), tools = hostTools([echo('a')]);
    r.setTurn('s', { actionId: 'act-1', tools });
    const token = r.open('s');
    expect(r.resolve(token)?.turn?.actionId).toBe('act-1');
    r.setTurn('s', { actionId: 'act-2', tools });
    r.endTurn('s', 'act-1');
    expect(r.resolve(token)?.turn?.actionId).toBe('act-2');
    r.endTurn('s', 'act-2');
    expect(r.resolve(token)).toEqual({ sessionId: 's' });
    r.setTurn('s', { actionId: 'act-3', tools }); r.setTurn('s', undefined);
    expect(r.resolve(token)?.turn).toBeUndefined();
    r.close('s');
    expect(r.resolve(token)).toBeUndefined();
    expect(r.open('s')).not.toBe(token);
  });

  it('a secret made for a turn reaches that turn only and is forgotten when it ends; an earlier turn\'s end forgets nothing newer', () => {
    const r = new TurnToolRegistry(), tools = hostTools([echo('a')]);
    const t1 = r.open('s', 'act-1');
    expect(t1).toMatch(/^[a-f0-9]{64}$/);
    r.setTurn('s', { actionId: 'act-1', tools });
    expect(r.resolve(t1)).toMatchObject({ sessionId: 's', turn: { actionId: 'act-1' } });
    r.endTurn('s', 'act-0');
    expect(r.resolve(t1)?.turn?.actionId).toBe('act-1');
    r.endTurn('s', 'act-1');
    expect(r.resolve(t1)).toBeUndefined();
    // the next turn's secret is new, and the earlier one stays refused
    const t2 = r.open('s', 'act-2');
    expect(t2).not.toBe(t1);
    expect(r.resolve(t1)).toBeUndefined();
    r.setTurn('s', { actionId: 'act-2', tools });
    // a turn whose secret was made for another turn: that secret never reaches it
    r.setTurn('s', { actionId: 'act-3', tools });
    expect(r.resolve(t2)).toBeUndefined();
    expect(r.resolve(r.open('s'))?.turn?.actionId).toBe('act-3');
    // a late end of act-2 clears nothing of act-3
    r.endTurn('s', 'act-2');
    expect(r.resolve(r.open('s'))?.turn?.actionId).toBe('act-3');
  });

  it('a secret is made for each turn for Grok, Gemini and Cursor (the bridge ends with the turn\'s process), and is the session\'s for Hermes', () => {
    expect(bridgePerTurn({ provider: 'grok' })).toBe(true);
    expect(bridgePerTurn({ provider: 'antigravity' })).toBe(true);
    expect(bridgePerTurn({ provider: 'cursor' })).toBe(false);
    expect(bridgePerTurn({ provider: 'local' })).toBe(false);
  });

  it('is handed to Grok, Local · Hermes, Gemini in either mode and Cursor (2026-11-20); Claude, Codex and Local · Strata have their own channel', () => {
    const base = { model: 'm', policy: 'review' as const, trustRuntime: true as const };
    expect(takesToolBridge({ provider: 'grok', config: base })).toBe(true);
    expect(takesToolBridge({ provider: 'local', config: { ...base, localRuntime: 'hermes' } })).toBe(true);
    expect(takesToolBridge({ provider: 'local', config: base })).toBe(false);
    expect(takesToolBridge({ provider: 'antigravity', config: { ...base, access: 'standard' } })).toBe(true);
    expect(takesToolBridge({ provider: 'antigravity', config: { ...base, access: 'restricted' } })).toBe(true);
    expect(takesToolBridge({ provider: 'antigravity', config: base })).toBe(true);
    expect(takesToolBridge({ provider: 'cursor', config: base })).toBe(false);
    expect(takesToolBridge({ provider: 'cursor', config: { ...base, approvals: 'trusted' } })).toBe(false);
    for (const provider of ['claude', 'codex'] as const) expect(takesToolBridge({ provider, config: base }), provider).toBe(false);
  });
});

describe('the routes', () => {
  const setup = () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const registry = h.ctx.turnTools;
    const a = registry.open('session-a'), b = registry.open('session-b');
    return { ...h, registry, a, b, get: (headers: Record<string, string>) => call(h.app, 'GET', '/api/turn-tools', undefined, headers), post: (body: unknown, headers: Record<string, string>) => call(h.app, 'POST', '/api/turn-tools/call', body, headers) };
  };
  const as = (token: string) => ({ [TURN_TOOLS_HEADER]: token });

  it('answers a bare 404 to no secret, a wrong one, the page key alone and a browser page', async () => {
    const f = setup();
    f.registry.setTurn('session-a', { actionId: 'act-a', tools: hostTools([echo('a')]) });
    const nope = { status: 404, json: { error: 'Not found' } };
    for (const headers of [{}, NO_PAGE_KEY, as(fakeToken()), as(f.a.toUpperCase()), as(`${f.a.slice(0, 63)}${f.a.endsWith('0') ? '1' : '0'}`), as(f.a.slice(0, 32)), { origin: 'http://127.0.0.1:4871', ...as(f.a) }]) {
      expect(await f.get(headers), JSON.stringify(headers)).toEqual(nope);
      expect(await f.post({ name: 'echo_a', input: { text: 'x' }, callId: 'c1' }, headers), JSON.stringify(headers)).toEqual(nope);
    }
    // call() sends the page key's cookie with a change, as the page does: it opens nothing here
    expect(await call(f.app, 'POST', '/api/turn-tools/call', { name: 'echo_a', input: { text: 'x' }, callId: 'c1' })).toEqual(nope);
  });

  it('refuses a request that came through the remote door, even with the right secret', async () => {
    const f = setup();
    f.registry.setTurn('session-a', { actionId: 'act-a', tools: hostTools([echo('a')]) });
    const door = new Hono();
    door.use('*', async (c, next) => { c.set('listener', { door: true, origins: ['https://pc.example.ts.net'], device: { id: 'd1', name: 'iPad' } }); await next(); });
    registerTurnToolRoutes(door.basePath('/api'), f.registry);
    const local = new Hono();
    local.use('*', async (c, next) => { c.set('listener', { door: false, origins: [] }); await next(); });
    registerTurnToolRoutes(local.basePath('/api'), f.registry);
    for (const [app, status] of [[door, 404], [local, 200]] as const) {
      expect((await app.request('http://127.0.0.1/api/turn-tools', { headers: as(f.a) })).status).toBe(status);
      expect((await app.request('http://127.0.0.1/api/turn-tools/call', { method: 'POST', headers: { ...as(f.a), 'content-type': 'application/json' }, body: JSON.stringify({ name: 'echo_a', input: { text: 'x' }, callId: 'c1' }) })).status).toBe(status);
    }
  });

  it('lists the running turn\'s tools and runs a call for it; between turns the list is empty and a call says so', async () => {
    const f = setup();
    expect(await f.get(as(f.a))).toEqual({ status: 200, json: { tools: [] } });
    expect(await f.post({ name: 'echo_a', input: { text: 'x' }, callId: 'c1' }, as(f.a))).toEqual({ status: 200, json: { text: NO_TURN, success: false } });
    f.registry.setTurn('session-a', { actionId: 'act-a', tools: hostTools([echo('a')]) });
    const listed = await f.get(as(f.a));
    expect(listed.json.tools).toHaveLength(1);
    expect(listed.json.tools[0]).toMatchObject({ name: 'echo_a', description: 'Echo for a', inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 100 } }, required: ['text'] } });
    expect(listed.json.tools[0].inputSchema.$schema).toBeUndefined();
    expect(await f.post({ name: 'echo_a', input: { text: 'hello' }, callId: 'c1' }, as(f.a))).toEqual({ status: 200, json: { text: 'a heard hello as act-a:c1', success: true } });
    // the tool's own validation decides the arguments; a refusal is an ordinary failed result
    expect((await f.post({ name: 'echo_a', input: { text: 7 }, callId: 'c2' }, as(f.a))).json).toMatchObject({ success: false, text: expect.stringMatching(/Invalid arguments/) });
    f.registry.endTurn('session-a', 'act-a');
    expect(await f.get(as(f.a))).toEqual({ status: 200, json: { tools: [] } });
    expect((await f.post({ name: 'echo_a', input: { text: 'x' }, callId: 'c3' }, as(f.a))).json).toEqual({ text: NO_TURN, success: false });
  });

  it('one session\'s secret never reaches another session\'s tools', async () => {
    const f = setup();
    f.registry.setTurn('session-a', { actionId: 'act-a', tools: hostTools([echo('a')]) });
    f.registry.setTurn('session-b', { actionId: 'act-b', tools: hostTools([echo('b')]) });
    expect((await f.get(as(f.a))).json.tools.map((t: { name: string }) => t.name)).toEqual(['echo_a']);
    expect((await f.get(as(f.b))).json.tools.map((t: { name: string }) => t.name)).toEqual(['echo_b']);
    expect((await f.post({ name: 'echo_b', input: { text: 'x' }, callId: 'c1' }, as(f.a))).json).toEqual({ text: 'Unknown Lattice Aspect tool echo_b.', success: false });
    expect((await f.post({ name: 'echo_b', input: { text: 'x' }, callId: 'c1' }, as(f.b))).json).toEqual({ text: 'b heard x as act-b:c1', success: true });
    // b's turn ending changes nothing for a
    f.registry.endTurn('session-b', 'act-b');
    expect((await f.get(as(f.a))).json.tools).toHaveLength(1);
  });

  it('takes a strict, bounded body', async () => {
    const f = setup();
    f.registry.setTurn('session-a', { actionId: 'act-a', tools: hostTools([echo('a')]) });
    expect((await f.post({ name: 'echo_a', input: { text: 'x' }, callId: 'c1', extra: true }, as(f.a))).status).toBe(400);
    expect((await f.post({ name: '../echo', input: {}, callId: 'c1' }, as(f.a))).status).toBe(400);
    expect((await f.post({ name: 'echo_a', input: { text: 'x' }, callId: 'c 1' }, as(f.a))).status).toBe(400);
    expect((await f.post({ name: 'echo_a', input: { text: 'x'.repeat(70 * 1024) }, callId: 'c1' }, as(f.a))).status).toBe(413);
    // other paths get no exemption from the page key through this prefix
    for (const url of ['/api/turn-tools/../agents/new', '/api/turn-tools/%2e%2e/agents/new', '/api/turn-toolsx']) expect((await call(f.app, 'POST', url, {}, { ...NO_PAGE_KEY, ...as(f.a) })).status, url).toBeGreaterThanOrEqual(400);
  });
});

describe('the bridge process, end to end', () => {
  it('refuses to start without its settings, or with an address that is not this PC\'s loopback', () => {
    const token = fakeToken();
    expect(bridgeSettings({ [TURN_TOOLS_URL_ENV]: 'http://127.0.0.1:4999', [TURN_TOOLS_TOKEN_ENV]: token })).toEqual({ url: 'http://127.0.0.1:4999', token });
    for (const url of ['http://localhost:4999', 'https://127.0.0.1:4999', 'http://127.0.0.1:4999/', 'http://127.0.0.1:99999', 'http://10.0.0.2:4999', 'http://127.0.0.1:4999@evil.example']) expect(bridgeSettings({ [TURN_TOOLS_URL_ENV]: url, [TURN_TOOLS_TOKEN_ENV]: token }), url).toBeUndefined();
    expect(bridgeSettings({ [TURN_TOOLS_URL_ENV]: 'http://127.0.0.1:4999' })).toBeUndefined();
    expect(bridgeSettings({ [TURN_TOOLS_URL_ENV]: 'http://127.0.0.1:4999', [TURN_TOOLS_TOKEN_ENV]: 'short' })).toBeUndefined();
  });

  it('a turn of a stand-in Grok gets the bridge with a secret of that turn; an MCP client lists its tools and runs vault_search through it; after the turn the secret is refused and the bridge ends by itself', async () => {
    const h = testApp({ vault: true, vaultFiles: { '00 - Start Here/Home.md': '# Home\n\nneedle-bridge in the shared essentials.\n', '05 - Timeline/2026-11.md': '# November\n\nneedle-bridge outside the scope.\n' } });
    void h.ctx.rooms.stop();
    const port = await freePort();
    // the service's own app on a port of its own (never 4871 or 4875), sharing the registry the managed sessions set
    const app = createApp({ ...h.ctx, config: { ...h.config, port } });
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));

    // a stand-in runtime: it records the spec and keeps its turn running until the test ends it
    const specs: RuntimeSpec[] = [];
    let endTurn: () => void = () => undefined;
    const standIn: RuntimeAdapter = {
      id: 'grok',
      start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
        specs.push(s);
        let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
        const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; }), exited = new Promise<void>((r) => { exit = r; });
        sink.process?.({ pid: 700611, createdAt: '133700000000000611', executable: 'C:\\synthetic\\grok.exe' });
        // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
        // follows waits for that submission
        const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
        endTurn = () => void submitted.then((ok) => { if (!ok) return; finish({ state: 'finished' }); exit(); });
        return { generation: s.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => 'stand-in' };
      },
    };
    const deps = { vault: h.ctx.vault, trust: h.ctx.trust, files: h.ctx.files, enabled: true };
    const managed = new ManagedSessions({ config: { ...h.config, appRoot: REPO, port }, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { grok: standIn }, trust: h.ctx.trust, checkWriter: async () => undefined,
      hostTools: (s) => { const tools = vaultToolsFor(deps, s); return tools.length ? hostTools(tools) : undefined; }, turnTools: { registry: h.ctx.turnTools } });
    cleanup.push(() => { endTurn(); void managed.shutdown(); managed.detachForQuit(false); });
    const agent = managed.create({ provider: 'grok', idempotencyKey: randomUUID(), config: { model: 'grok-4.6', policy: 'review', trustRuntime: true } });
    await managed.send(agent.id, { idempotencyKey: randomUUID(), text: 'Look in my notes.' });
    await waitFor(() => specs.length === 1 || undefined, 10_000);
    const bridge = specs[0]!.toolBridge!;
    expect(bridge).toMatchObject({ name: TOOL_BRIDGE_NAME, command: process.execPath });
    expect(bridge.args.at(-1)).toBe('--turn-tools');
    expect(bridge.env[TURN_TOOLS_URL_ENV]).toBe(`http://127.0.0.1:${port}`);
    // a secret made for this turn (Grok's bridge ends with its turn's process), bound to this session and this turn
    expect(h.ctx.turnTools.resolve(bridge.env[TURN_TOOLS_TOKEN_ENV])).toMatchObject({ sessionId: agent.id, turn: { actionId: specs[0]!.actionId } });
    expect(bridge.folder).toBe(path.join(h.config.dataDir, 'managed-bridge', agent.id));
    // only the platform variables, the address and the secret: nothing else of the service's environment
    expect(Object.keys(bridge.env).filter((k) => !/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|LANG|LC_ALL|TSX_TSCONFIG_PATH|ELECTRON_RUN_AS_NODE|AGENTIC_OS_TURN_TOOLS_URL|AGENTIC_OS_TURN_TOOLS_TOKEN)$/i.test(k) && bridge.env[k] !== '')).toEqual([]);

    // the runtime's side: an MCP client starts the bridge exactly as the spec says, with a time limit
    const transport = new StdioClientTransport({ command: bridge.command, args: bridge.args, env: bridge.env, stderr: 'pipe' });
    let said = ''; transport.stderr?.on('data', (d: Buffer) => { said += String(d); });
    const client = new Client({ name: 'stand-in-runtime', version: '1.0.0' });
    let closed = false;
    // the bridge is recorded once connected (its process held by the transport) and ended past the limit or at cleanup only by
    // its exact identity: after the close it may have exited and its number gone to another process (stand-in-ends.ts)
    const limit = setTimeout(() => { void stands.endAll(); }, 45_000);
    cleanup.push(async () => { clearTimeout(limit); await client.close().catch(() => undefined); await stands.endAll(); });
    await client.connect(transport, { timeout: 30_000 });
    stands.push(transport.pid);
    client.onclose = () => { closed = true; };
    const pid = transport.pid!;
    const listed = await client.listTools(undefined, { timeout: 25_000 });
    expect(listed.tools.map((t) => t.name).sort()).toEqual(['vault_list', 'vault_read', 'vault_search']);
    expect(listed.tools.find((t) => t.name === 'vault_search')?.inputSchema).toMatchObject({ type: 'object', properties: { query: { type: 'string' } } });
    const found = await client.callTool({ name: 'vault_search', arguments: { query: 'needle-bridge' } }, undefined, { timeout: 25_000 });
    expect(found.isError).toBe(false);
    const text = (found.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(JSON.parse(text).results.map((r: { path: string }) => r.path)).toEqual(['00 - Start Here/Home.md']);
    expect(text).not.toContain('outside the scope');
    // the trust model recorded it for this agent, through the tool, under this turn's action
    const record = h.ctx.trust.audit.read({}).records.find((r) => r.via.tool === 'vault_search');
    expect(record).toMatchObject({ asked: { kind: 'agent', id: agent.id }, via: { kind: 'tool', tool: 'vault_search' }, outcome: 'allowed' });
    expect(record!.via.ref.startsWith(`${specs[0]!.actionId}:`)).toBe(true);
    const refused = await client.callTool({ name: 'vault_read', arguments: { path: '05 - Timeline/2026-11.md' } }, undefined, { timeout: 25_000 });
    expect(refused.isError).toBe(true);

    // the turn ends: its secret is forgotten, so the same bridge reaches nothing, is told so, and ends by itself
    endTurn();
    await waitFor(() => (managed.get(agent.id).execution === 'finished' ? true : undefined), 10_000);
    expect(h.ctx.turnTools.resolve(bridge.env[TURN_TOOLS_TOKEN_ENV])).toBeUndefined();
    const after = await client.callTool({ name: 'vault_search', arguments: { query: 'needle-bridge' } }, undefined, { timeout: 25_000 });
    expect(after).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringMatching(/did not accept this tool bridge \(its turn has ended/) }] });
    await waitFor(() => closed || undefined, 15_000);
    expect(processAlive(pid)).toBe(false);
    expect(said).toContain('The Lattice Aspect tool bridge ended: Lattice Aspect no longer accepts it.');
    // the bridge said nothing of its secret
    expect(said).not.toContain(bridge.env[TURN_TOOLS_TOKEN_ENV]!);
  }, 90_000);

  it('Codex (2026-11-10): a resumed thread gets, through the bridge, only the tools it was not started with; a new thread gets none', async () => {
    const h = testApp({ vault: true, vaultFiles: { '00 - Start Here/Home.md': '# Home\n' } });
    void h.ctx.rooms.stop();
    const specs: RuntimeSpec[] = [];
    let endTurn: () => void = () => undefined, started: string[] = ['vault_list', 'vault_read'];
    const standIn: RuntimeAdapter = {
      id: 'codex',
      start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
        specs.push(s);
        let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
        const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; }), exited = new Promise<void>((r) => { exit = r; });
        // as codex.ts does: a thread it starts records the tools it was started with (here only two of the three)
        sink.process?.({ pid: 700621, createdAt: '133700000000000621', executable: 'C:\\synthetic\\codex.exe' });
        // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
        // follows waits for that submission
        const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(s.nativeId ?? `native-${s.osId}`, s.nativeId ? undefined : { hostTools: started }); sink.acknowledged(`turn-${s.actionId}`); });
        endTurn = () => void submitted.then((ok) => { if (!ok) return; finish({ state: 'finished' }); exit(); });
        return { generation: s.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => 'stand-in' };
      },
    };
    const deps = { vault: h.ctx.vault, trust: h.ctx.trust, files: h.ctx.files, enabled: true };
    const managed = new ManagedSessions({ config: { ...h.config, appRoot: REPO }, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { codex: standIn }, trust: h.ctx.trust, checkWriter: async () => undefined,
      hostTools: (s) => { const tools = vaultToolsFor(deps, s); return tools.length ? hostTools(tools) : undefined; }, turnTools: { registry: h.ctx.turnTools } });
    cleanup.push(() => { endTurn(); void managed.shutdown(); managed.detachForQuit(false); });
    const turn = async (id: string) => {
      const n = specs.length;
      await managed.send(id, { idempotencyKey: randomUUID(), text: 'Look in my notes.' });
      await waitFor(() => specs.length === n + 1 || undefined, 10_000);
      return specs[n]!;
    };
    const finished = async (id: string) => { endTurn(); await waitFor(() => (managed.get(id).execution === 'finished' ? true : undefined), 10_000); };
    const agent = managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'gpt-5', policy: 'review', trustRuntime: true } });
    // a new thread: its tools are dynamic tools, so no bridge; the thread records what it was started with
    const first = await turn(agent.id);
    expect(first.hostTools?.specs.map((t) => t.name).sort()).toEqual(['vault_list', 'vault_read', 'vault_search']);
    expect(first.toolBridge).toBeUndefined();
    await finished(agent.id);
    expect(managed.get(agent.id).binding.hostTools).toEqual(['vault_list', 'vault_read']);
    // resumed: the bridge carries only the one it lacks, under a secret of this turn. The owner's call (2026-11-10): the
    // bridge adds the app's tools; the stored agent's files, network, approvals and locations stay exactly as they were
    const stored = () => { const s = managed.get(agent.id); return { access: s.config.access, network: s.config.network, approvals: s.config.approvals, locations: s.config.locations, config: JSON.stringify(s.config), configVersion: s.configVersion, cwd: s.cwd }; };
    const was = stored();
    const second = await turn(agent.id);
    expect(stored()).toEqual(was);
    expect(second.config).toEqual(managed.get(agent.id).config);
    expect(second.toolBridge).toMatchObject({ name: TOOL_BRIDGE_NAME });
    const held = h.ctx.turnTools.resolve(second.toolBridge!.env[TURN_TOOLS_TOKEN_ENV]);
    expect(held).toMatchObject({ sessionId: agent.id, turn: { actionId: second.actionId } });
    expect(held!.turn!.tools.specs.map((t) => t.name)).toEqual(['vault_search']);
    expect(await held!.turn!.tools.call('vault_read', { path: '00 - Start Here/Home.md' }, { callId: 'c1' })).toMatchObject({ success: false, text: expect.stringMatching(/not available through this bridge/) });
    await finished(agent.id);
    // a thread whose tools were never recorded (started before 2026-11-10) gets them all through the bridge
    const legacy = managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'gpt-5', policy: 'review', trustRuntime: true } });
    started = ['vault_list', 'vault_read', 'vault_search'];
    await turn(legacy.id); await finished(legacy.id);
    const live = managed.get(legacy.id); delete live.binding.hostTools;
    const third = await turn(legacy.id);
    expect(h.ctx.turnTools.resolve(third.toolBridge!.env[TURN_TOOLS_TOKEN_ENV])!.turn!.tools.specs.map((t) => t.name).sort()).toEqual(['vault_list', 'vault_read', 'vault_search']);
    await finished(legacy.id);
    // and once its thread has them all, a resume needs no bridge
    live.binding.hostTools = ['vault_list', 'vault_read', 'vault_search'];
    expect((await turn(legacy.id)).toolBridge).toBeUndefined();
  }, 60_000);

  it('Local · Hermes gets the session\'s lasting secret: the same turn after turn, reaching nothing between turns', async () => {
    const h = testApp({ vault: true, vaultFiles: { '00 - Start Here/Home.md': '# Home\n' } }); void h.ctx.rooms.stop();
    const specs: RuntimeSpec[] = [];
    const capture: RuntimeAdapter = { id: 'capture', start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      specs.push(s);
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
      sink.process?.({ pid: 700613, createdAt: '133700000000000613', executable: 'C:\\synthetic\\hermes.exe' });
      // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
      // follows waits for that submission
      const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
      setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
      return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
    } };
    const deps = { vault: h.ctx.vault, trust: h.ctx.trust, files: h.ctx.files, enabled: true };
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { local: capture }, trust: h.ctx.trust, checkWriter: async () => undefined,
      hostTools: (s) => hostTools(vaultToolsFor(deps, s)), turnTools: { registry: h.ctx.turnTools } });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const hermes = managed.create({ provider: 'local', idempotencyKey: randomUUID(), config: { model: 'hermes:default', policy: 'review', access: 'standard', network: 'on', localRuntime: 'hermes', trustRuntime: true } });
    for (const text of ['one', 'two']) {
      const n = specs.length;
      await managed.send(hermes.id, { idempotencyKey: randomUUID(), text });
      await waitFor(() => (specs.length === n + 1 && managed.get(hermes.id).execution === 'finished') || undefined, 10_000);
    }
    const [first, second] = specs.map((s) => s.toolBridge!.env[TURN_TOOLS_TOKEN_ENV]!);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toBe(first);
    expect(h.ctx.turnTools.resolve(first)).toEqual({ sessionId: hermes.id });
  }, 30_000);

  it('hands Grok the bridge with its tools and leaves it out on a turn with none', async () => {
    const h = testApp({ vault: true, vaultFiles: { '00 - Start Here/Home.md': '# Home\n' } }); void h.ctx.rooms.stop();
    const specs: RuntimeSpec[] = [];
    const capture: RuntimeAdapter = { id: 'capture', start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      specs.push(s);
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
      sink.process?.({ pid: 700612, createdAt: '133700000000000612', executable: 'C:\\synthetic\\runtime.exe' });
      // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
      // follows waits for that submission
      const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(`native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
      setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
      return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
    } };
    const deps = { vault: h.ctx.vault, trust: h.ctx.trust, files: h.ctx.files, enabled: true };
    let withTools = true;
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { grok: capture }, trust: h.ctx.trust, checkWriter: async () => undefined,
      hostTools: (s) => (withTools ? hostTools(vaultToolsFor(deps, s).length ? vaultToolsFor(deps, s) : [echo('x')]) : undefined), turnTools: { registry: h.ctx.turnTools } });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const withBridge = managed.create({ provider: 'grok', idempotencyKey: randomUUID(), config: { model: 'grok-4.6', policy: 'workspace', trustRuntime: true, network: 'on' } });
    await managed.send(withBridge.id, { idempotencyKey: randomUUID(), text: 'one' });
    await waitFor(() => (specs.length === 1 && managed.get(withBridge.id).execution === 'finished') || undefined, 10_000);
    expect(specs[0]!.hostTools?.specs.length).toBeGreaterThan(0);
    expect(specs[0]!.toolBridge).toMatchObject({ name: TOOL_BRIDGE_NAME, folder: path.join(h.config.dataDir, 'managed-bridge', withBridge.id) });
    withTools = false;
    const grok = managed.create({ provider: 'grok', idempotencyKey: randomUUID(), config: { model: 'grok-4.6', policy: 'review', trustRuntime: true } });
    await managed.send(grok.id, { idempotencyKey: randomUUID(), text: 'two' });
    await waitFor(() => (specs.length === 2 && managed.get(grok.id).execution === 'finished') || undefined, 10_000);
    expect(specs[1]!.toolBridge).toBeUndefined();
  }, 30_000);
});

describe('the bridge ends by itself (review of 2026-11-10: Hermes\' gateway may keep the servers it starts)', () => {
  it('ends when its parent is gone, or when idle while no turn runs; a running turn keeps it; the service is asked only once idle', async () => {
    const asked: string[] = [];
    const turn = (state: TurnState) => async () => { asked.push(state); return state; };
    expect(await endReason({ parentAlive: false, idleFor: 0, idleMs: 1000, turn: turn('running') })).toBe('the process that started it is gone');
    expect(await endReason({ parentAlive: true, idleFor: 999, idleMs: 1000, turn: turn('between') })).toBeUndefined();
    expect(asked).toEqual([]);
    expect(await endReason({ parentAlive: true, idleFor: 1000, idleMs: 1000, turn: turn('running') })).toBeUndefined();
    expect(await endReason({ parentAlive: true, idleFor: 1000, idleMs: 1000, turn: turn('between') })).toMatch(/idle, and no turn of its conversation is running/);
    expect(await endReason({ parentAlive: true, idleFor: 1000, idleMs: 1000, turn: turn('refused') })).toMatch(/no longer accepts it/);
    expect(await endReason({ parentAlive: true, idleFor: 1000, idleMs: 1000, turn: turn('unreachable') })).toMatch(/could not be reached/);
    expect(asked).toEqual(['running', 'between', 'refused', 'unreachable']);
  });

  it('a process is gone once it has exited; the idle wait is ten minutes, and can only be made shorter', async () => {
    expect(processAlive(process.pid)).toBe(true);
    expect(processAlive(0)).toBe(true);
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    const pid = child.pid!;
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    expect(processAlive(pid)).toBe(false);
    expect(IDLE_MS).toBe(600_000);
    expect(idleLimit({})).toBe(IDLE_MS);
    expect(idleLimit({ [TURN_TOOLS_IDLE_ENV]: '1500' })).toBe(1500);
    for (const v of ['100', '600000', '3600000', 'x', '-5', '1.5']) expect(idleLimit({ [TURN_TOOLS_IDLE_ENV]: v }), v).toBe(IDLE_MS);
  });

  it('the process, end to end: kept while a turn runs, ended once idle with no turn', async () => {
    // a stand-in service on a port of its own: it lists one tool while "running" is on, none after
    let running = true, gets = 0;
    const token = fakeToken();
    const service = http.createServer((req, res) => {
      if (req.url !== '/api/turn-tools' || req.headers[TURN_TOOLS_HEADER] !== token) { res.writeHead(404).end('{}'); return; }
      gets++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ tools: running ? [{ name: 'vault_search', inputSchema: { type: 'object' } }] : [] }));
    });
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => { service.close(() => resolve()); service.closeAllConnections(); }));
    const port = (service.address() as net.AddressInfo).port;
    const entry = path.join(REPO, 'server', 'agents', 'managed', 'tools-bridge.ts');
    const env = { SYSTEMROOT: process.env.SYSTEMROOT ?? '', PATH: process.env.PATH ?? '', TSX_TSCONFIG_PATH: path.join(REPO, 'tsconfig.server.json'), [TURN_TOOLS_URL_ENV]: `http://127.0.0.1:${port}`, [TURN_TOOLS_TOKEN_ENV]: token, [TURN_TOOLS_IDLE_ENV]: '600' };
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', tsx, entry, '--turn-tools'], env, stderr: 'pipe' });
    let said = ''; transport.stderr?.on('data', (d: Buffer) => { said += String(d); });
    const client = new Client({ name: 'stand-in-runtime', version: '1.0.0' });
    let closed = false;
    // the bridge is recorded once connected (its process held by the transport) and ended past the limit or at cleanup only by
    // its exact identity: after the close it may have exited and its number gone to another process (stand-in-ends.ts)
    const limit = setTimeout(() => { void stands.endAll(); }, 45_000);
    cleanup.push(async () => { clearTimeout(limit); await client.close().catch(() => undefined); await stands.endAll(); });
    await client.connect(transport, { timeout: 30_000 });
    stands.push(transport.pid);
    client.onclose = () => { closed = true; };
    const pid = transport.pid!;
    expect((await client.listTools(undefined, { timeout: 25_000 })).tools.map((t) => t.name)).toEqual(['vault_search']);
    // idle well past its wait, but a turn is running: it asked and stayed
    await waitFor(() => (gets >= 3 ? true : undefined), 15_000);
    expect(closed).toBe(false);
    expect(processAlive(pid)).toBe(true);
    // no turn any more: it ends by itself, saying why
    running = false;
    await waitFor(() => closed || undefined, 15_000);
    expect(processAlive(pid)).toBe(false);
    expect(said).toContain('The Lattice Aspect tool bridge ended: idle, and no turn of its conversation is running.');
    expect(said).not.toContain(token);
  }, 60_000);
});
