import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// The repository look is answered at once here, as in the other files that run a runtime through the service: what this
// file checks is which MCP servers a turn starts and how long its start waits on them.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import { forgetReach, loopbackAddress, reachLine, REACH_AT_ONCE, REACH_TOTAL_MS, unreachable } from '../agents/managed/mcp-reach.js';
import { CodexManagedAdapter, MCP_BESIDE_WORDS, shownCodexText } from '../agents/managed/codex.js';
import { mcpOffArgs, trustedLaunchArgs } from '../agents/managed/codex-profile.js';
import { CODEX_CONTRACT, SHOWN_ONLY, codexTurnUses } from '../agents/managed/codex-contract.js';
import { grokMcpServers } from '../agents/managed/mcp-servers.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { McpWait, RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { mcpWaitWords, timingLine } from '../../shared/timing.js';
import type { EffectivePolicy, ManagedConfig } from '../../shared/unified.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';

/**
 * An MCP server that cannot be reached does not hold a turn (mcp-reach package, 2026-11-13). On the owner’s PC every managed
 * Codex turn waited about twenty seconds before his message was submitted: fusion_360, an http server at 127.0.0.1:27182
 * whose program was closed, held each of Codex's two listings of its servers for about ten seconds (an isolated, offline
 * Codex 0.167.0 on his PC: 9.52 s and 9.49 s, 0.03 s with the server switched off at launch). Before a turn, each local
 * http server it would start is asked with a TCP connect; one that refuses is left out of that turn the way its runtime
 * leaves a server out, and the turn says so once. Stand-ins only: the stand-in Codex (managed-runtime-fixture.ts,
 * reach-mcp) takes its wait for an enabled fusion_360 at each listing, as Codex does.
 */
const cleanup: Array<() => unknown> = [];
afterEach(async () => { forgetReach(); for (const c of cleanup.splice(0).reverse()) { try { await c(); } catch { /* the next one still runs */ } } });
const tmp = (name: string) => { const d = tmpDir(`aos-reach-${name}-`); cleanup.push(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const lines = (file: string): any[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
/** A loopback port nothing is listening at: one the system handed out and that was closed again. */
const closedPort = () => new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
/** A loopback port something is listening at, until the test ends; port: that one. */
const listen = async (port = 0) => { const s = net.createServer((c) => c.end()); await new Promise<void>((r) => s.listen(port, '127.0.0.1', r)); cleanup.push(() => new Promise<void>((r) => s.close(() => r()))); return (s.address() as net.AddressInfo).port; };

describe('the look at a local MCP server', () => {
  it('reads only an http or https address on a loopback host; localhost is both of its addresses', () => {
    expect(loopbackAddress('http://127.0.0.1:27182/mcp')).toEqual({ hosts: ['127.0.0.1'], port: 27182 });
    expect(loopbackAddress('https://LOCALHOST/mcp')).toEqual({ hosts: ['127.0.0.1', '::1'], port: 443 });
    expect(loopbackAddress('http://[0:0:0:0:0:0:0:1]:9/x')).toEqual({ hosts: ['::1'], port: 9 });
    expect(loopbackAddress('http://127.5.6.7/')).toEqual({ hosts: ['127.5.6.7'], port: 80 });
    for (const no of ['http://192.168.1.5:80/', 'https://mcp.example.com/mcp', 'ws://127.0.0.1:9/', 'python.exe', 'http://[::ffff:127.0.0.1]:3/', 'not a url']) expect(loopbackAddress(no), no).toBeUndefined();
  });

  it('leaves out only an address that refuses: one listening, a remote one and a command are left as they are', async () => {
    const up = await listen(), down = await closedPort();
    const out = await unreachable([{ name: 'up', endpoint: `http://127.0.0.1:${up}/mcp` }, { name: 'down', endpoint: `http://127.0.0.1:${down}/mcp` }, { name: 'remote', endpoint: 'https://mcp.example.com/mcp' }, { name: 'tool', endpoint: 'python.exe' }]);
    expect(out).toEqual([{ name: 'down', endpoint: `http://127.0.0.1:${down}/mcp` }]);
  });

  it('only a refusal counts: no answer in time, any other error, or localhost answering on one of its addresses leave it as it is', async () => {
    const via = (answers: Record<string, 'refused' | 'listening' | 'unknown' | 'absent'>) => async (host: string) => answers[host]!;
    expect(await unreachable([{ name: 'quiet', endpoint: 'http://127.0.0.1:41001/x' }], async () => 'unknown')).toEqual([]);
    expect(await unreachable([{ name: 'both', endpoint: 'http://localhost:41002/x' }], via({ '127.0.0.1': 'refused', '::1': 'listening' }))).toEqual([]);
    expect(await unreachable([{ name: 'v4', endpoint: 'http://localhost:41003/x' }], via({ '127.0.0.1': 'refused', '::1': 'absent' }))).toEqual([{ name: 'v4', endpoint: 'http://localhost:41003/x' }]);
    expect(await unreachable([{ name: 'odd', endpoint: 'http://localhost:41004/x' }], via({ '127.0.0.1': 'refused', '::1': 'unknown' }))).toEqual([]);
    expect(await unreachable([{ name: 'thrown', endpoint: 'http://127.0.0.1:41005/x' }], async () => { throw new Error('boom'); })).toEqual([]);
    // a look that has not answered by the whole look's bound counts as not known; the turn does not wait for it
    const t = Date.now();
    expect(await unreachable([{ name: 'late', endpoint: 'http://127.0.0.1:41006/x' }], () => new Promise((r) => setTimeout(() => r('refused'), REACH_TOTAL_MS + 400)))).toEqual([]);
    expect(Date.now() - t).toBeLessThan(REACH_TOTAL_MS + 300);
  });

  it('asks each address once while its answer is kept, and never more than a few at once', async () => {
    let calls = 0, now = 0, most = 0;
    const via = async () => { calls++; now++; most = Math.max(most, now); await new Promise((r) => setTimeout(r, 30)); now--; return 'refused' as const; };
    const targets = Array.from({ length: 10 }, (_, i) => ({ name: `s${i}`, endpoint: `http://127.0.0.1:${42000 + i}/mcp` }));
    const [a, b] = await Promise.all([unreachable(targets, via), unreachable(targets, via)]);
    expect(a.map((x) => x.name)).toEqual(targets.map((x) => x.name)); expect(b).toEqual(a);
    expect(calls).toBe(10);
    expect(most).toBeLessThanOrEqual(REACH_AT_ONCE);
    await unreachable(targets, via);
    expect(calls).toBe(10);
    forgetReach(); await unreachable(targets.slice(0, 1), via);
    expect(calls).toBe(11);
  });

  it('says once, in plain words, what the turn does', () => {
    expect(reachLine({ how: 'left-out', servers: [{ name: 'fusion_360', endpoint: 'http://127.0.0.1:27182/mcp' }] }, 'Codex')).toBe('fusion_360 is left out of this turn: nothing is listening at its local address (http://127.0.0.1:27182/mcp). The turn runs without it, and it is tried again on the next turn.');
    expect(reachLine({ how: 'left-out', servers: [{ name: 'a', endpoint: 'http://127.0.0.1:1/' }, { name: 'b', endpoint: 'http://localhost:2/' }] }, 'Claude')).toMatch(/^a and b are left out of this turn: nothing is listening at their local addresses \(http:\/\/127\.0\.0\.1:1\/; http:\/\/localhost:2\/\)\. The turn runs without them, and they are tried again on the next turn\.$/);
    expect(reachLine({ how: 'said', servers: [{ name: 'fusion_360', endpoint: 'http://127.0.0.1:27182/mcp' }] }, 'Grok')).toBe('Nothing is listening at the local address of fusion_360 (http://127.0.0.1:27182/mcp). Grok starts the MCP servers of its own configuration itself, so Lattice Aspect cannot leave it out of this turn, and Grok may wait for it as it starts; switching it off in Grok\'s own configuration while the program that serves it is closed avoids that.');
  });

  it('reads Grok\'s own servers by name and address only', () => {
    const dir = tmp('own'), grok = path.join(dir, 'config.toml'), claude = path.join(dir, '.claude.json');
    fs.writeFileSync(grok, ['[models]', 'default = "grok-4"', '', '[mcp_servers.fusion_360]', 'url = "http://127.0.0.1:27182/mcp"', '[mcp_servers.fusion_360.headers]', 'X-Key = "never-read"', '', '[mcp_servers.off]', 'url = "http://127.0.0.1:9/x"', 'enabled = false'].join('\n'));
    fs.writeFileSync(claude, JSON.stringify({ primaryApiKey: 'never-read', mcpServers: { maya: { type: 'stdio', command: 'maya.exe', env: { T: 'never-read' } }, fusion_360: { type: 'http', url: 'http://127.0.0.1:1/other' } } }));
    const g = grokMcpServers({ claude, codex: path.join(dir, 'none.toml'), grok });
    expect(g.map((s) => [s.name, s.transport, s.endpoint, s.available])).toEqual([['fusion_360', 'http', 'http://127.0.0.1:27182/mcp', true], ['maya', 'stdio', 'maya.exe', true], ['off', 'http', 'http://127.0.0.1:9/x', false]]);
    expect(JSON.stringify(g)).not.toContain('never-read');
  });
});

describe('Codex\'s own words, shown plainly', () => {
  it('a server\'s failure and a warning lose Rust\'s type names, and an address keeps only what Connections shows', () => {
    const said = shownCodexText('MCP startup failed: handshaking with MCP server failed: Send message error Transport [codex_rmcp_client::tool_list_changes::ToolListChanges<x::Worker<y>>] error: Client error: HTTP request failed: http/request failed: error sending request for url (http://127.0.0.1:27182/mcp?token=fixture-secret-value), when send initialize request');
    expect(said).toBe('MCP startup failed: handshaking with MCP server failed: Send message error Transport error: Client error: HTTP request failed: http/request failed: error sending request for url (http://127.0.0.1:27182/mcp), when send initialize request');
    expect(shownCodexText('see https://user:pw@mcp.example.com/api/s/abcdef1234567890abcd/mcp#frag.')).toBe('see https://mcp.example.com/api/s/[hidden]/mcp.');
    expect(shownCodexText('x'.repeat(500))).toHaveLength(240);
    expect(shownCodexText('C:\\Users\\Someone\\.codex\\config.toml: unknown field', 'C:\\Users\\someone')).toBe('~\\.codex\\config.toml: unknown field');
  });
  it('its start-up reports and warnings are in its contract, and a Codex without them is refused nothing (they are only shown)', () => {
    for (const m of SHOWN_ONLY) { expect(Object.keys(CODEX_CONTRACT.notifications), m).toContain(m); expect(codexTurnUses(false), m).not.toContain(m); expect(codexTurnUses(true), m).not.toContain(m); }
  });
  it('the launch switch for a server, only for a name that can be written safely', () => {
    expect(mcpOffArgs(['fusion_360', 'bad name', 'a.b'])).toEqual(['-c', 'mcp_servers.fusion_360.enabled=false']);
    expect(trustedLaunchArgs(false, undefined, ['fusion_360']).slice(-5)).toEqual(['-c', 'mcp_servers.fusion_360.enabled=false', 'app-server', '--listen', 'stdio://']);
  });
});

describe('the start\'s wait on its MCP servers in the stage times', () => {
  it('names how long and which servers, and says nothing of a short one', () => {
    expect(mcpWaitWords({ mcp: [500, 10_020], mcp2: [10_100, 19_600], 'mcp!:fusion_360': 9_400, 'mcp:blender': 1_200 })).toBe('MCP servers held the start 9.52 s and 9.50 s (fusion_360 failed after 9.40 s, blender 1.20 s)');
    expect(mcpWaitWords({ mcp: [500, 900] })).toBeUndefined();
    // a listing beside the turn (2026-11-14) is said with its time, and never as holding the start
    expect(mcpWaitWords({ mcpBesideAsked: 700, mcpBeside: [700, 2210] })).toBe('MCP servers listed beside the turn in 1.51 s, holding nothing');
    expect(mcpWaitWords({ mcpBesideAsked: 700 })).toBe('MCP servers listed beside the turn, not finished when it ended');
    expect(mcpWaitWords({ mcp: [500, 10_020], mcpBeside: [10_100, 12_000] })).toBe('MCP servers held the start 9.52 s; MCP servers listed beside the turn in 1.90 s, holding nothing');
    expect(timingLine({ submitted: 2400, initialized: 540, ready: 2380, mcpReach: [10, 13] })).toBe('Start timing: submitted 2.40 s after it was recorded; runtime initialized 0.54 s, runtime ready 2.38 s; checks and waits: look at local MCP servers 0.00 s.');
  });
});

/** One Codex turn on the stand-in (reach-mcp), the adapter alone; leftOut: fusion_360 left out as the service does it. */
async function codexTurn(o: { config?: Partial<ManagedConfig>; leftOut?: boolean; nativeId?: string; waitMs?: number; mode?: string; context?: boolean; bridge?: boolean; answerAfterMs?: number }) {
  const root = tmp('codex'), home = path.join(root, 'home'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(root, 'mcp-wait-ms'), String(o.waitMs ?? 1200));
  const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', o.mode ?? 'reach-mcp')], needsShell: false };
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
  const adapter = new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' });
  let effective: Record<string, any> | undefined, initialized = 0, ready = 0;
  const events: Array<{ kind: string; text: string; detail?: any }> = [], waits: McpWait[] = [], policies: EffectivePolicy[] = [];
  const sink: RuntimeSink = {
    binding: (_id, policy) => { effective = policy.runtime; policies.push(policy); }, acknowledged: () => undefined, event: (e) => { events.push(e as never); }, resolved: () => undefined,
    request: (r) => { setTimeout(() => void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { q: ['one'] } } : { decision: r.decisions.includes('allow-turn') ? 'allow-turn' : 'deny' }), r.kind === 'input' ? o.answerAfterMs ?? 0 : 0); },
    stamp: () => { initialized = Date.now(); }, stage: (stage) => { if (stage === 'ready') ready = Date.now(); }, mcpWait: (w) => { waits.push(w); },
  };
  // the attached context's helper and the tool bridge are only listed by the stand-in, never started (slow-cmd-mcp)
  const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', ...(o.nativeId ? { nativeId: o.nativeId } : {}), config: { model: 'fixture-model', policy: 'workspace', network: 'on', trustRuntime: true, ...o.config } as ManagedConfig, ...(o.leftOut ? { mcpLeftOut: [{ name: 'fusion_360', endpoint: 'http://127.0.0.1:27182/mcp' }] } : {}), ...(o.context ? { contextServer: { command: 'never-started.exe', args: [] } } : {}), ...(o.bridge ? { toolBridge: { name: 'agentic_os_tools', command: 'never-started.exe', args: [], env: {}, folder: root } } : {}) }, sink);
  const result = await handle.done; await handle.close();
  const calls = lines(path.join(root, 'calls.jsonl'));
  return { result, effective, policies, events, waits, calls, wait: ready - initialized, argv: calls.find((c) => c.fixture === 'argv')?.args as string[], params: (method: string) => calls.find((m) => m.method === method)?.params };
}
const TRUSTED = { access: 'standard', approvals: 'trusted' } as const;

describe('Codex: a server nothing is listening at does not hold the turn (stand-in Codex)', () => {
  it('before, below Trusted (named, so on): an enabled fusion_360 holds both listings, and the start says which server and why, in plain lines', async () => {
    const r = await codexTurn({ config: { access: 'standard', mcp: ['fusion_360'], accessContract: 4 } });
    expect(r.result).toMatchObject({ state: 'finished' });
    // the stand-in takes 1.2 s at each listing for an enabled fusion_360: the runtime is ready two waits after it initialized
    expect(r.wait).toBeGreaterThanOrEqual(2 * 1200);
    expect(r.params('thread/start').config.mcp_servers).toEqual({ blender: { enabled: false }, fusion_360: { enabled: true }, maya: { enabled: false } });
    // its reports are plain lines now: no "Unmapped Codex notification" for them, the burst said once, the warning without its secret
    const texts = r.events.filter((e) => e.kind === 'diagnostic').map((e) => e.text);
    expect(texts.filter((t) => /Unmapped Codex notification: (mcpServer\/startupStatus\/updated|warning)/.test(t))).toEqual([]);
    expect(texts.filter((t) => t.startsWith('Codex\'s MCP servers: fusion_360 failed (MCP startup failed: handshaking with MCP server failed: Send message error Transport error: Client error: HTTP request failed: http/request failed: error sending request for url (http://127.0.0.1:27182/mcp)'))).toHaveLength(1);
    expect(texts.find((t) => t.startsWith('Codex warning:'))).toBe('Codex warning: MCP startup incomplete for http://127.0.0.1:27182/mcp/s/[hidden]/x');
    expect(JSON.stringify(r.events)).not.toContain('fixture-secret-value');
    // and the stage times are told each wait, with the server that held it
    expect(r.waits).toHaveLength(2);
    for (const w of r.waits) { expect(w.to - w.from).toBeGreaterThanOrEqual(1200); expect(w.servers[0]).toMatchObject({ name: 'fusion_360', failed: true }); }
  }, 60_000);

  it('after, Trusted: fusion_360 is off at launch and for the thread alone, nothing waits, and the record says it was left out', async () => {
    const r = await codexTurn({ config: TRUSTED, leftOut: true });
    expect(r.result).toMatchObject({ state: 'finished' });
    expect(r.wait).toBeLessThan(1000);
    expect(r.argv.join(' ')).toContain('-c mcp_servers.fusion_360.enabled=false app-server');
    // nothing else of his setup is touched: the thread's overrides switch off that server and no other
    expect(r.params('thread/start').config.mcp_servers).toEqual({ fusion_360: { enabled: false } });
    expect(r.effective?.mcpServers.map((m: { name: string }) => m.name)).toEqual(['blender', 'maya']);
    expect(r.effective?.mcpLeftOut).toEqual([{ name: 'fusion_360', endpoint: 'http://127.0.0.1:27182/mcp', why: 'nothing listening at its local address' }]);
    expect(r.waits.filter((w) => !w.beside)).toEqual([]);
    // a resumed thread too
    const resumed = await codexTurn({ config: TRUSTED, leftOut: true, nativeId: 'thread-reach-1' });
    expect(resumed.result).toMatchObject({ state: 'finished' });
    expect(resumed.params('thread/resume').config.mcp_servers).toEqual({ fusion_360: { enabled: false } });
    expect(resumed.wait).toBeLessThan(1000);
  }, 60_000);

  it('after, below Trusted: a named server left out counts as expected to be absent, never as a mismatch that refuses the turn', async () => {
    // the service has taken fusion_360 out of config.mcp (turnReach), so the adapter switches it off like any server not named
    const r = await codexTurn({ config: { access: 'standard', mcp: ['maya'], accessContract: 4 }, leftOut: true });
    expect(r.result).toMatchObject({ state: 'finished' });
    expect(r.params('thread/start').config.mcp_servers).toEqual({ blender: { enabled: false }, fusion_360: { enabled: false }, maya: { enabled: true } });
    expect(r.argv.join(' ')).toContain('mcp_servers.fusion_360.enabled=false');
    expect(r.effective?.mcpServers).toEqual([{ name: 'maya', status: 'connected' }]);
    expect(r.wait).toBeLessThan(1000);
  }, 60_000);
});

describe('Codex: the thread\'s listing beside a Trusted turn (stand-in, a local command server that takes 1.5 s to start)', () => {
  const SLOW = { mode: 'slow-cmd-mcp', waitMs: 1500 } as const;
  const listings = (r: Awaited<ReturnType<typeof codexTurn>>) => r.calls.filter((m) => m.method === 'mcpServerStatus/list').map((m) => m.params);
  it('a Trusted turn is submitted without waiting for it, and still records what loaded once the listing comes', async () => {
    // The owner answers the stand-in's question after 2.5 s, so the turn is still running when the listing comes
    const r = await codexTurn({ ...SLOW, config: TRUSTED, answerAfterMs: 2500 });
    expect(r.result).toMatchObject({ state: 'finished' });
    expect(r.wait).toBeLessThan(1000);
    // nothing before the thread starts a server (no listing then), and the thread's own is asked once, beside the turn
    expect(listings(r).filter((p) => !p.threadId)).toEqual([]);
    expect(listings(r).filter((p) => p.threadId && p.serverName === undefined)).toHaveLength(1);
    expect(r.effective?.mcpServers).toEqual([{ name: 'blender', status: 'connected' }, { name: 'maya', status: 'connected' }, { name: 'slow_cmd', status: 'connected' }]);
    expect(r.effective?.ownSetup?.mcpServers).toBe(3);
    // its policy says, until the listing has come, that its servers are listed beside the turn, and then how many ran
    expect(r.policies[0]!.enforcement.join(' ')).toContain(`nothing of it switched off for this turn: ${MCP_BESIDE_WORDS},`);
    expect(r.policies.at(-1)!.enforcement.join(' ')).toContain('nothing of it switched off for this turn: 3 MCP servers,');
    // the stage times: the listing was asked and came 1.5 s later, holding nothing; no wait held the start
    expect(r.waits.filter((w) => !w.beside)).toEqual([]);
    expect(r.waits.map((w) => w.beside)).toEqual(['asked', 'listed']);
    const listed = r.waits.find((w) => w.beside === 'listed')!;
    expect(listed.to - listed.from).toBeGreaterThanOrEqual(1500);
  }, 60_000);

  it('a turn below Trusted with the same slow server named waits and checks as today', async () => {
    const r = await codexTurn({ ...SLOW, config: { access: 'standard', mcp: ['slow_cmd'], accessContract: 4 } });
    expect(r.result).toMatchObject({ state: 'finished' });
    expect(r.wait).toBeGreaterThanOrEqual(2 * 1500);
    expect(listings(r).filter((p) => !p.threadId)).toHaveLength(1);
    expect(listings(r).filter((p) => p.threadId && p.serverName === undefined)).toHaveLength(1);
    expect(r.params('thread/start').config.mcp_servers).toEqual({ blender: { enabled: false }, maya: { enabled: false }, slow_cmd: { enabled: true } });
    expect(r.effective?.mcpServers).toEqual([{ name: 'slow_cmd', status: 'connected' }]);
    expect(r.waits.filter((w) => !w.beside)).toHaveLength(2);
    expect(r.waits.filter((w) => w.beside)).toEqual([]);
  }, 60_000);

  it('a Trusted turn with an attached context waits for its helper only, asked alone of the thread', async () => {
    const r = await codexTurn({ ...SLOW, config: TRUSTED, context: true, answerAfterMs: 2500 });
    expect(r.result).toMatchObject({ state: 'finished' });
    expect(r.wait).toBeLessThan(1000);
    expect(listings(r).filter((p) => p.threadId && p.serverName === 'agentic_context')).toHaveLength(1);
    expect(r.params('thread/start').config.mcp_servers.agentic_context).toMatchObject({ command: 'never-started.exe', enabled: true });
    expect(r.effective?.mcpServers.map((m: { name: string }) => m.name)).toEqual(['blender', 'maya', 'slow_cmd']);
  }, 60_000);

  it('a Codex that will not list one server (an older one): the helper is checked on the full listing as before, which the turn then waits for', async () => {
    const r = await codexTurn({ ...SLOW, mode: 'slow-cmd-mcp-old', config: TRUSTED, context: true });
    expect(r.result).toMatchObject({ state: 'finished' });
    expect(r.wait).toBeGreaterThanOrEqual(1500);
    expect(r.effective?.mcpServers.map((m: { name: string }) => m.name)).toEqual(['blender', 'maya', 'slow_cmd']);
    expect(r.waits.filter((w) => w.beside)).toEqual([]);
  }, 60_000);

  it('a Trusted turn that takes the tool bridge on a resumed thread names its servers from the configuration, or from the listing as before when a plugin could add one', async () => {
    const r = await codexTurn({ ...SLOW, config: TRUSTED, bridge: true, nativeId: 'thread-bridge-1' });
    expect(r.result).toMatchObject({ state: 'finished' });
    expect(r.wait).toBeLessThan(1000);
    expect(r.calls.filter((m) => m.method === 'config/read')).toHaveLength(1);
    expect(listings(r).filter((p) => !p.threadId)).toEqual([]);
    expect(r.params('thread/resume').config.mcp_servers.agentic_os_tools).toMatchObject({ command: 'never-started.exe', enabled: true });
    const plugin = await codexTurn({ ...SLOW, mode: 'slow-cmd-mcp-plugin', config: TRUSTED, bridge: true, nativeId: 'thread-bridge-2' });
    expect(plugin.result).toMatchObject({ state: 'finished' });
    expect(listings(plugin).filter((p) => !p.threadId)).toHaveLength(1);
    expect(plugin.wait).toBeGreaterThanOrEqual(1500);
  }, 60_000);
});

describe('the service: the look before a turn, the left-out server, the one line and the stage times (stand-in Codex)', () => {
  function service(adapter: RuntimeAdapter, codexConfig: string, extra: Record<string, unknown> = {}) {
    const h = testApp(); void h.ctx.rooms.stop();
    const dir = tmp('sources'), codex = path.join(dir, 'config.toml');
    fs.writeFileSync(codex, codexConfig);
    const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: adapter, codex: adapter, grok: adapter, antigravity: adapter, local: adapter }, checkWriter: async () => undefined, mcpSources: { claude: path.join(dir, 'none.json'), codex, antigravity: path.join(dir, 'none-agy.json'), grok: path.join(dir, 'none-grok.toml') }, ...extra };
    const managed = new ManagedSessions(deps as never); h.ctx.agents.managed = managed;
    cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
    return { h, managed };
  }
  const codexConfig = (port: number) => ['[mcp_servers.blender]', 'command = "blender-mcp.exe"', '', '[mcp_servers.fusion_360]', `url = "http://127.0.0.1:${port}/mcp"`, '', '[mcp_servers.maya]', 'command = "maya-mcp.exe"', ''].join('\n');

  it('a Trusted Codex turn leaves out the server that refuses, says so once and is not held; once something listens there, it is tried again, and the listing of its servers runs beside the turn', async () => {
    const port = await closedPort(), root = tmp('codex-run'), home = path.join(root, 'home'); fs.mkdirSync(home);
    fs.writeFileSync(path.join(root, 'mcp-wait-ms'), '1200');
    const adapter = new CodexManagedAdapter({ path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', 'reach-mcp')], needsShell: false }, { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root }, { account: 'chatgpt', modelProvider: 'openai' });
    const { managed } = service(adapter, codexConfig(port));
    const s = managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Reach', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, network: 'on', ...TRUSTED } as ManagedConfig });
    const answered = new Set<string>();
    const turn = async (text: string) => {
      const sent = await managed.send(s.id, { idempotencyKey: randomUUID(), text });
      await waitFor(() => {
        // the stand-in's question comes to the owner (its approvals a Trusted turn declines itself): answered as he would
        for (const r of managed.snapshot(s.id).requests.filter((x) => x.state === 'pending' && !answered.has(x.id))) { answered.add(r.id); void managed.answer(r.id, r.binding, r.kind === 'input' ? { decision: 'answer', answers: { q: ['one'] } } : { decision: 'deny' }).catch(() => undefined); }
        const a = managed.snapshot(s.id).actions.find((x) => x.id === sent.id);
        return a && (a.terminalResult || ['failed', 'cancelled'].includes(a.delivery)) && managed.custody.get(s.id)?.state === 'released' && !managed.get(s.id).activeAction ? a : undefined;
      }, 45_000);
      const events = managed.snapshot(s.id).events.filter((e) => e.actionId === sent.id && e.kind === 'diagnostic');
      return { action: managed.snapshot(s.id).actions.find((x) => x.id === sent.id)!, texts: events.map((e) => e.text) };
    };
    const first = await turn('first');
    expect(first.action.delivery).toBe('acknowledged');
    expect(first.texts.filter((t) => / left out of this turn/.test(t))).toEqual([`fusion_360 is left out of this turn: nothing is listening at its local address (http://127.0.0.1:${port}/mcp). The turn runs without it, and it is tried again on the next turn.`]);
    const timing = first.texts.find((t) => t.startsWith('Start timing:'))!;
    expect(timing).toMatch(/look at local MCP servers \d+\.\d+ s/);
    expect(timing).not.toMatch(/MCP servers held the start/);
    const calls = lines(path.join(root, 'calls.jsonl'));
    expect(calls.find((c) => c.fixture === 'argv').args.join(' ')).toContain('-c mcp_servers.fusion_360.enabled=false');
    expect(calls.find((m) => m.method === 'thread/start').params.config.mcp_servers).toEqual({ fusion_360: { enabled: false } });
    // something listens there now: the next turn starts it again (and the stand-in, which still fails it, holds the start)
    await listen(port); forgetReach();
    const second = await turn('second');
    expect(second.action.delivery).toBe('acknowledged');
    expect(second.texts.filter((t) => / left out of this turn/.test(t))).toEqual([]);
    const resumed = lines(path.join(root, 'calls.jsonl')).filter((m) => m.method === 'thread/resume').at(-1);
    expect(resumed.params.config.mcp_servers).toEqual({});
    // a Trusted turn is not held by the listing of its servers (2026-11-14): it runs beside the turn, and the line says so
    const secondTiming = second.texts.find((t) => t.startsWith('Start timing:'))!;
    expect(secondTiming).not.toMatch(/MCP servers held the start/);
    expect(secondTiming).toMatch(/MCP servers listed beside the turn/);
  }, 90_000);

  it('every runtime: Claude, Codex, OpenCode and Local are not handed it; Gemini and Grok start their own, so it is said; a listening one and a command are handed as before', async () => {
    const down = await closedPort(), up = await listen();
    class Capture implements RuntimeAdapter {
      id = 'capture'; specs: RuntimeSpec[] = [];
      start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
        this.specs.push(spec);
        let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
        const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
        sink.process?.({ pid: 700601, createdAt: '133700000000000601', executable: 'C:\\synthetic\\runtime.exe' });
        const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
        setTimeout(() => void submitted.then((ok) => { if (!ok) return; finish({ state: 'finished' }); exit(); }), 5);
        return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => 'fixture' };
      }
    }
    const capture = new Capture(), h = testApp(); void h.ctx.rooms.stop();
    h.config.local = { ...h.config.local, endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
    const dir = tmp('every'), at = (port: number) => `http://127.0.0.1:${port}/mcp`;
    const files = { claude: path.join(dir, '.claude.json'), codex: path.join(dir, 'config.toml'), antigravity: path.join(dir, 'mcp_config.json'), grok: path.join(dir, 'grok.toml') };
    fs.writeFileSync(files.claude, JSON.stringify({ mcpServers: { fusion_360: { type: 'http', url: at(down) }, maya: { type: 'stdio', command: 'maya-mcp.exe' }, up: { type: 'http', url: at(up) } } }));
    fs.writeFileSync(files.codex, ['[mcp_servers.fusion_360]', `url = "${at(down)}"`, '[mcp_servers.maya]', 'command = "maya-mcp.exe"', ''].join('\n'));
    fs.writeFileSync(files.antigravity, JSON.stringify({ mcpServers: { fusion_360: { serverUrl: at(down) } } }));
    fs.writeFileSync(files.grok, ['[mcp_servers.fusion_360]', `url = "${at(down)}"`, ''].join('\n'));
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: capture, codex: capture, grok: capture, antigravity: capture, opencode: capture, local: capture }, checkWriter: async () => undefined, mcpSources: files } as never);
    h.ctx.agents.managed = managed;
    cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
    const base = { policy: 'workspace', trustRuntime: true, network: 'on', access: 'standard' } as const;
    const agents = {
      claude: managed.create({ idempotencyKey: randomUUID(), provider: 'claude', title: 'Claude', config: { ...base, model: 'claude-fixture', mcp: ['fusion_360', 'maya', 'up'] } as ManagedConfig }),
      codex: managed.create({ idempotencyKey: randomUUID(), provider: 'codex', title: 'Codex', config: { ...base, model: 'fixture-model', mcp: ['fusion_360', 'maya'] } as ManagedConfig }),
      hermes: managed.create({ idempotencyKey: randomUUID(), provider: 'local', title: 'Hermes', config: { ...base, model: 'hermes:default', localRuntime: 'hermes', policy: 'review', mcp: ['fusion_360', 'maya'] } as ManagedConfig }),
      strata: managed.create({ idempotencyKey: randomUUID(), provider: 'local', title: 'Strata', config: { ...base, model: 'strata:fixture', role: 'edit', mcp: ['fusion_360', 'maya'] } as ManagedConfig }),
      grok: managed.create({ idempotencyKey: randomUUID(), provider: 'grok', title: 'Grok', config: { ...base, model: 'grok-4.6', approvals: 'trusted' } as ManagedConfig }),
      opencode: managed.create({ idempotencyKey: randomUUID(), provider: 'opencode', title: 'OpenCode', config: { ...base, model: 'lattice-local-fixture/model', localEndpoint: 'fixture', approvals: 'ask', mcp: ['fusion_360', 'maya', 'up'] } as ManagedConfig }),
      antigravity: managed.create({ idempotencyKey: randomUUID(), provider: 'antigravity', title: 'Gemini', config: { ...base, model: 'gemini-fixture-high', approvals: 'trusted' } as ManagedConfig }),
    };
    const turnOf = async (id: string) => {
      const sent = await managed.send(id, { idempotencyKey: randomUUID(), text: 'look' });
      const spec = await waitFor(() => capture.specs.find((x) => x.actionId === sent.id), 15_000);
      await waitFor(() => (managed.get(id).execution === 'finished' && !managed.get(id).activeAction) || undefined, 15_000);
      return { spec, lines: managed.snapshot(id).events.filter((e) => e.actionId === sent.id && e.kind === 'diagnostic' && /listening/.test(e.text)).map((e) => e.text) };
    };
    const leftOut = `fusion_360 is left out of this turn: nothing is listening at its local address (${at(down)}). The turn runs without it, and it is tried again on the next turn.`;
    // handed by Agentic OS: the server is not handed, the others are, and the adapter is told what was left out
    for (const [name, handed] of [['claude', ['maya', 'up']], ['opencode', ['maya', 'up']], ['hermes', ['maya']], ['strata', ['maya']]] as const) {
      const t = await turnOf(agents[name].id);
      expect(Object.keys(t.spec.mcpServers ?? {}).sort(), name).toEqual([...handed]);
      expect(t.spec.config.mcp, name).toEqual([...handed]);
      expect(t.spec.mcpLeftOut, name).toEqual([{ name: 'fusion_360', endpoint: at(down) }]);
      expect(t.lines, name).toEqual([leftOut]);
    }
    // Codex reads its own configuration: the name leaves config.mcp, and the adapter switches it off (codex.ts)
    const codex = await turnOf(agents.codex.id);
    expect(codex.spec.config.mcp).toEqual(['maya']); expect(codex.spec.mcpServers).toBeUndefined();
    expect(codex.spec.mcpLeftOut).toEqual([{ name: 'fusion_360', endpoint: at(down) }]);
    expect(codex.lines).toEqual([leftOut]);
    // their own servers: nothing about the turn changes, and the activity says which local server is not listening
    for (const name of ['grok', 'antigravity'] as const) {
      const t = await turnOf(agents[name].id);
      expect(t.spec.mcpLeftOut, name).toBeUndefined();
      expect(t.lines, name).toHaveLength(1);
      expect(t.lines[0], name).toMatch(new RegExp(`^Nothing is listening at the local address of fusion_360 \\(${at(down).replace(/[.]/g, '\\.')}\\)\\. \\S+ starts the MCP servers of its own configuration itself, so Lattice Aspect cannot leave it out of this turn`));
    }
  }, 120_000);

  it('a bare service (no MCP files of its own) looks at nothing, so no test or tool depends on the PC it runs on', async () => {
    const look = vi.fn(async () => []);
    const { managed } = service({ id: 'never', start: () => { throw new Error('not started here'); } } as RuntimeAdapter, codexConfig(1), { mcpSources: undefined, mcpReach: look });
    // the look is the service's own: reached only through a turn, which is not needed to see that it is off without files
    expect((managed as unknown as { deps: { mcpSources?: unknown } }).deps.mcpSources).toBeUndefined();
    expect(await (managed as unknown as { turnReach(s: unknown): Promise<unknown> }).turnReach({ provider: 'codex', config: { model: 'm', policy: 'workspace', ...TRUSTED } })).toBeUndefined();
    expect(look).not.toHaveBeenCalled();
  });
});
