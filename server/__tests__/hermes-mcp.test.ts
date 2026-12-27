import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { HermesManagedAdapter, hermesMcpLimitProblem, readHermesCapabilities } from '../agents/managed/hermes.js';
import { acpHandedMcpServers, acpMcpListChars, acpSecretValues, bridgeSecretValues, hiddenSignal, withoutSecrets } from '../agents/managed/acp-turn.js';
import { TURN_TOOLS_TOKEN_ENV } from '../agents/managed/tools-bridge.js';
import { ownerMcpDefinitions, ownerMcpServers, type McpSources } from '../agents/managed/mcp-servers.js';
import type { RuntimeAdapter, RuntimeSink, RuntimeSpec, ToolBridge } from '../agents/managed/contract.js';
import { mcpGroup } from '../connections/routes.js';
import { orchestratorTools } from '../orchestration/orchestrator.js';
import { buildCarryOnDraft } from '../orchestration/handoff.js';
import { deliveryKey } from '../platform/mcp-inbox.js';
import { ACCESS_CONTRACT, MCP_EVERY, accessCompatibility, accessContractFor, describeAccess, startingConnections, takesNamedMcp, widens } from '../../shared/access.js';
import { HERMES_MCP_KEPT, HERMES_MCP_RESUME, HERMES_OWN_MCP, hermesConfigProblem } from '../../shared/local-runtimes.js';
import { diagnosticPrivacy } from '../../shared/diagnostic-privacy.js';
import { LIMIT_WORDS_MAX } from '../../shared/limits.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { call, testApp, tmpDir, waitFor } from './helpers.js';
import { expectHermesPrompt } from './hermes-prompt.js';

/**
 * Local · Hermes and the owner's MCP servers (the owner, 2026-11-11): the servers its permissions name, from
 * those Connections lists (the stand-in Claude, Codex and Gemini configurations written here), handed through ACP session/new
 * and session/load beside the tool bridge, in the transports the stand-in declares; Off and no permission hand nothing; the
 * hand-over recorded before the turn; Read refused; secret values kept out of everything Agentic OS writes or answers; the
 * Orchestrator and the gateway grant none. Stand-ins only (fixtures/fake-hermes.cjs): no real Hermes, gateway or server.
 */
const STAND_IN = path.join(__dirname, 'fixtures', 'fake-hermes.cjs');
const SECRET = 'hermes-mcp-secret-0001', SECRET2 = 'hermes-mcp-secret-0002';
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });
const HERMES: ManagedConfig = { model: 'hermes:default', policy: 'review', access: 'standard', network: 'on', localRuntime: 'hermes', trustRuntime: true };
const BRIDGE: ToolBridge = { name: 'agentic_os_tools', command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\app\\tools-bridge.js'], env: { AGENTIC_OS_TURN_TOOLS_TOKEN: 'bridge-token-fixture' }, folder: 'C:\\never-written\\bridge' };
const ACP_BRIDGE = { name: 'agentic_os_tools', command: BRIDGE.command, args: BRIDGE.args, env: [{ name: 'AGENTIC_OS_TURN_TOOLS_TOKEN', value: 'bridge-token-fixture' }] };
const DEFS: NonNullable<RuntimeSpec['mcpServers']> = {
  github: { type: 'stdio', command: 'github-mcp.exe', args: ['--stdio'], env: { GITHUB_TOKEN: SECRET } },
  remote: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: `Bearer ${SECRET2}` } },
  events: { type: 'sse', url: 'https://events.example.com/sse' },
};
const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/** The owner's three configurations, as a stand-in: github in all three (Claude's is handed), and one of each kind. */
function writeSources(dir: string): McpSources {
  const sources = { claude: path.join(dir, 'claude', '.claude.json'), codex: path.join(dir, 'codex', 'config.toml'), antigravity: path.join(dir, 'gemini', 'mcp_config.json') };
  for (const f of Object.values(sources)) fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(sources.claude, JSON.stringify({ mcpServers: { github: { type: 'stdio', command: 'github-mcp.exe', env: { GITHUB_TOKEN: SECRET } }, remote: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: `Bearer ${SECRET2}` } }, socket: { type: 'ws', url: 'ws://127.0.0.1:9' } } }));
  fs.writeFileSync(sources.codex, [
    '[mcp_servers.github]', 'command = "codex-github.exe"',
    '[mcp_servers.wiki]', 'command = \'C:\\Tools\\wiki-mcp.exe\'', 'args = ["--root", "C:\\\\Notes", \'--fast\']', 'startup_timeout_sec = 20', '[mcp_servers.wiki.env]', `WIKI_KEY = "${SECRET}"`,
    '[mcp_servers.figma]', 'url = "https://mcp.figma.example/mcp"', 'bearer_token_env_var = "FIGMA_TOKEN"',
    '[mcp_servers.narrow]', 'command = "narrow.exe"', 'enabled_tools = ["read"]',
    '[mcp_servers.paused]', 'command = "paused.exe"', 'enabled = false',
    '[mcp_servers.long]', 'command = "long.exe"', 'args = [', '  "a",', ']',
    '[mcp_servers.inline]', 'url = "https://inline.example/mcp"', `http_headers = { "X-Key" = "${SECRET2}", Region = 'eu' }`,
  ].join('\n'));
  fs.writeFileSync(sources.antigravity, JSON.stringify({ mcpServers: { github: { command: 'agy-github.exe' }, notes: { command: 'notes-mcp.exe', args: ['--vault'] }, cloud: { serverUrl: 'https://cloud.example/mcp', headers: { 'X-Token': SECRET2 } }, sleeping: { command: 'z.exe', disabled: true } } }));
  return sources;
}

describe('the owner\'s servers, as Local · Hermes is handed them', () => {
  it('lists each name once, from Claude, then Codex, then Gemini, says where and why one cannot be handed, and shows no secret', () => {
    const sources = writeSources(tmpDir('aos-hermes-mcp-src-'));
    const listed = ownerMcpServers(sources);
    const by = Object.fromEntries(listed.map((s) => [s.name, s]));
    expect(listed.map((s) => s.name)).toEqual(['cloud', 'figma', 'github', 'inline', 'long', 'narrow', 'notes', 'paused', 'remote', 'sleeping', 'socket', 'wiki']);
    expect(by.github).toMatchObject({ from: 'claude', available: true, transport: 'stdio', source: expect.stringMatching(/^Claude \(.*\.claude\.json\); handed in place of the one of that name in Codex and Gemini$/) });
    expect(by.wiki).toMatchObject({ from: 'codex', available: true, transport: 'stdio', endpoint: 'wiki-mcp.exe' });
    expect(by.inline).toMatchObject({ from: 'codex', available: true, transport: 'http' });
    expect(by.notes).toMatchObject({ from: 'antigravity', available: true });
    expect(by.cloud).toMatchObject({ from: 'antigravity', available: true, transport: 'http', endpoint: 'https://cloud.example/mcp' });
    // what cannot be handed on is listed, not handed, with the reason in words
    expect(by.figma).toMatchObject({ available: false, reason: expect.stringMatching(/uses bearer_token_env_var, which Lattice Aspect cannot pass on through ACP/) });
    expect(by.narrow!.reason).toMatch(/uses enabled_tools/);
    expect(by.paused!.reason).toMatch(/switched off in your Codex configuration/);
    expect(by.long!.reason).toMatch(/in a form Lattice Aspect does not read/);
    expect(by.sleeping!.reason).toMatch(/switched off in your agy configuration/);
    expect(by.socket!.reason).toMatch(/transport \(ws\) is not supported/);
    expect(JSON.stringify(listed)).not.toContain(SECRET);
    expect(JSON.stringify(listed)).not.toContain(SECRET2);
  });

  it('reads a definition whole for a turn, from the configuration that lists it first, and refuses one gone or not handed on', () => {
    const sources = writeSources(tmpDir('aos-hermes-mcp-src-'));
    expect(ownerMcpDefinitions(sources, ['github', 'wiki', 'inline', 'cloud', 'notes'])).toEqual({
      github: { from: 'claude', definition: { type: 'stdio', command: 'github-mcp.exe', env: { GITHUB_TOKEN: SECRET } } },
      wiki: { from: 'codex', definition: { type: 'stdio', command: 'C:\\Tools\\wiki-mcp.exe', args: ['--root', 'C:\\Notes', '--fast'], env: { WIKI_KEY: SECRET } } },
      inline: { from: 'codex', definition: { type: 'http', url: 'https://inline.example/mcp', headers: { 'X-Key': SECRET2, Region: 'eu' } } },
      cloud: { from: 'antigravity', definition: { type: 'http', url: 'https://cloud.example/mcp', headers: { 'X-Token': SECRET2 } } },
      notes: { from: 'antigravity', definition: { type: 'stdio', command: 'notes-mcp.exe', args: ['--vault'] } },
    });
    expect(() => ownerMcpDefinitions(sources, ['figma'])).toThrow(/cannot be handed to Hermes: Its Codex definition uses bearer_token_env_var.*Nothing was started\./);
    expect(() => ownerMcpDefinitions(sources, ['gone'])).toThrow(/no longer in your Claude, Codex or Gemini configuration\. Nothing was started/);
  });

  it('the rules: read and act or off, Read refused with the reason, contract 10 only when named, and the card says what it is handed', () => {
    expect(ACCESS_CONTRACT).toBe(11);
    expect(hermesConfigProblem({ ...HERMES, mcp: ['github'] })).toBeUndefined();
    expect(hermesConfigProblem({ ...HERMES, mcpRead: ['github'] })).toMatch(/^Hermes gets the server directly, so the app only sees a tool call when Hermes asks/);
    expect(accessContractFor('local', { ...HERMES, mcp: ['github'] })).toBe(10);
    expect(accessContractFor('local', { ...HERMES, mcp: [MCP_EVERY] })).toBe(10);
    expect(accessContractFor('local', HERMES)).toBe(3);
    // a Strata agent, or another runtime, never takes 10 (Strata in Standard Local keeps 8, its command tool)
    expect(accessContractFor('claude', { ...HERMES, localRuntime: undefined, mcp: ['github'] })).toBe(4);
    expect(accessContractFor('local', { ...HERMES, model: 'strata:m', localRuntime: undefined })).toBe(8);
    // Local is keyed on its sub-runtime (review of 2026-11-11), each by its own rule: Hermes in its only mode, and since the
    // merge with Local · Strata's MCP servers (access contract 9) Strata in Standard Local, never in Project Restricted
    expect(takesNamedMcp('local', 'standard', 'hermes')).toBe(true);
    expect(takesNamedMcp('local', 'standard', 'strata')).toBe(true);
    expect(takesNamedMcp('local', 'restricted', 'strata')).toBe(false);
    expect(takesNamedMcp('local', 'standard')).toBe(false);
    expect(startingConnections('local', 'restricted', { connections: 'all' }, 'strata').mcp).toEqual([]);
    expect(startingConnections('local', 'standard', { connections: 'all' }, 'hermes').mcp).toEqual([MCP_EVERY]);
    // an earlier contract cannot hold it, and a later one is refused: never run without the servers its owner named
    expect(accessCompatibility({ ...HERMES, mcp: ['github'], accessContract: 8 })).toMatch(/require access contract 10/);
    expect(accessCompatibility({ ...HERMES, mcp: ['github'], accessContract: 10 })).toBeUndefined();
    expect(accessCompatibility({ ...HERMES, accessContract: 3 })).toBeUndefined();
    const card = describeAccess({ provider: 'local', config: { ...HERMES, mcp: [MCP_EVERY], accessContract: 10 }, cwd: 'C:\\w' });
    expect(card.mcp).toEqual(['every server set up in your Claude, Codex and Gemini']);
    expect(card.mcpDetail).toMatch(/when a reply starts.*Hermes only asks before using one of their tools if it chooses to.*can't turn those off.*No real reply has confirmed yet/);
    expect(card.tools).toMatch(/The MCP server every server set up in your Claude, Codex and Gemini, given by the app, beside those in its own Hermes settings/);
    expect(describeAccess({ provider: 'local', config: { ...HERMES, accessContract: 3 }, cwd: 'C:\\w' }).limits).toContain(HERMES_OWN_MCP);
    // how Off reaches a resumed conversation, and that a real turn has not confirmed it, said where a server is named
    expect(card.limits).toContain(HERMES_MCP_RESUME);
    expect(card.mcpDetail).toContain(HERMES_MCP_RESUME);
    expect(HERMES_MCP_RESUME).toMatch(/but a real Hermes reply hasn't confirmed that yet\.$/);
    expect(widens('local', HERMES, { ...HERMES, mcp: [MCP_EVERY] })).toEqual(['uses every MCP server set up in your Claude, Codex and Gemini, to read and act, including servers you add later (they run as you)']);
    expect(widens('local', HERMES, { ...HERMES, mcp: ['github'] })).toEqual(['uses the MCP server github (it runs as you, outside its sandbox)']);
  });

  it('keeps secret values out of what Lattice Aspect words, even cut short', () => {
    const secrets = acpSecretValues({ mcpServers: DEFS });
    expect(secrets).toEqual([`Bearer ${SECRET2}`, SECRET]);
    expect(withoutSecrets(`a ${SECRET} b Bearer ${SECRET2}`, secrets)).toBe('a [hidden] b [hidden]');
    expect(withoutSecrets(`cut at ${SECRET.slice(0, 12)}`, secrets)).toBe('cut at [hidden]');
    // the values in a server's arguments and URL too (review of 2026-11-11), each also as JSON writes it; a bare flag is a word
    const more = acpSecretValues({ mcpServers: {
      a: { type: 'stdio', command: 'a.exe', args: ['--api-key=arg-secret-0003', '--token', 'tok-secret-0004', '--stdio', '-y'], env: { KEYS: 'C:\\keys\\env-secret-0009' } },
      b: { type: 'http', url: 'https://user:pw-secret-0005@mcp.example.com/hooks/path-secret-0006?api_key=query-secret-0007&x=1#frag-secret-0008' },
    } });
    for (const v of ['arg-secret-0003', 'tok-secret-0004', 'pw-secret-0005', 'path-secret-0006', 'query-secret-0007', 'frag-secret-0008', 'C:\\keys\\env-secret-0009', 'C:\\\\keys\\\\env-secret-0009']) expect(more, v).toContain(v);
    expect(more).not.toContain('--stdio');
    const ordinary = acpSecretValues({ mcpServers: {
      '3dsmax': { type: 'http', url: 'https://example.com/3dsmax/github/177' },
      runner: { type: 'stdio', command: 'node', args: ['server.js', 'github', 'winterflower', '--token', 'ordinary'] },
    } });
    expect(withoutSecrets('3dsmax github server.js ordinary', ordinary)).toBe('3dsmax github server.js [hidden]');
    expect(withoutSecrets('winterflower', ordinary)).toBe('[hidden]');
    const collision = acpSecretValues({ mcpServers: { github: { type: 'http', url: 'https://example.com/github', headers: { Authorization: 'github' } } } });
    expect(withoutSecrets('github', collision)).toBe('[hidden]');
    const echoed = `could not start ${JSON.stringify([{ args: ['--api-key=arg-secret-0003', '--token', 'tok-secret-0004'], env: [{ value: 'C:\\keys\\env-secret-0009' }] }, { url: 'https://user:pw-secret-0005@mcp.example.com/hooks/path-secret-0006?api_key=query-secret-0007&x=1#frag-secret-0008' }])}`;
    expect(withoutSecrets(echoed, more)).not.toMatch(/secret-000[3-9]/);
    expect(withoutSecrets(echoed, more)).toContain('--token');
    // the transports: stdio always; http and sse only when declared, the rest named
    expect(acpHandedMcpServers({ mcpServers: DEFS }, { agentCapabilities: { mcpCapabilities: { http: true } } })).toMatchObject({ owner: ['github', 'remote'], leftOut: [{ name: 'events', transport: 'sse' }] });
    expect(acpHandedMcpServers({ mcpServers: DEFS }, { agentCapabilities: { mcpCapabilities: { http: 'yes', sse: 1 } } })).toMatchObject({ owner: ['github'], leftOut: [{ name: 'remote' }, { name: 'events' }] });
  });

  it('hides the values in a refusal\'s signal as in its error, and says Hermes\'s own limits on how many servers and how large', () => {
    const hide = (t: string) => withoutSecrets(t, [SECRET]);
    expect(hiddenSignal({ code: '-32603', words: `rate limit exceeded: ${SECRET}` }, hide)).toEqual({ code: '-32603', words: 'rate limit exceeded: [hidden]' });
    expect(hiddenSignal({ code: SECRET, words: 'refused' }, hide)).toEqual({ words: 'refused' });
    expect(hiddenSignal(undefined, hide)).toBeUndefined();
    // 16 at most, the bridge counted (session_local_mcp.py validate_servers)
    const stdio = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `s${i}`, command: 'x.exe', args: [], env: [] }));
    expect(hermesMcpLimitProblem(stdio(16), 16, true)).toBeUndefined();
    expect(hermesMcpLimitProblem([{ name: 'agentic_os_tools' }, ...stdio(16)], 16, true)).toBe('Hermes takes at most 16 MCP servers in a conversation, their definitions at most 64 KB (65,536 characters as it writes them): its own limits. This agent names 16 of your servers through "every server", so this turn would hand Hermes 17 with Lattice Aspect\'s tool bridge. Name fewer servers in this agent\'s permissions.');
    // 64 KB as Hermes writes the list: compact JSON, a character beyond ASCII as \uXXXX (six characters)
    const big = [{ name: 'big', command: 'x.exe', args: [], env: [{ name: 'K', value: 'é'.repeat(11_000) }] }];
    expect(acpMcpListChars(big)).toBe(JSON.stringify(big).length + 5 * 11_000);
    expect(hermesMcpLimitProblem(big, 1, false)).toMatch(/This agent names 1 of your servers, so this turn would hand Hermes 1, whose definitions come to 66,\d{3} characters\. Name fewer servers/);
  });
});

function recorder() {
  const events: Array<{ kind: string; text: string; detail?: unknown }> = [];
  let policy: any;
  const sink: RuntimeSink = { binding: (_id, p) => { policy = p; }, acknowledged: () => undefined, event: (e) => { events.push({ kind: e.kind, text: e.text, detail: e.detail }); }, messageCompleted: () => undefined, request: () => undefined, resolved: () => undefined, identified: () => undefined };
  return { sink, events, policy: () => policy, diagnostics: () => events.filter((e) => e.kind === 'diagnostic').map((e) => e.text) };
}
function standIn(env: Record<string, string> = {}) {
  const root = tmpDir('aos-hermes-mcp-'), work = path.join(root, 'work'), data = path.join(root, 'data'); fs.mkdirSync(work); fs.mkdirSync(data);
  const adapter = new HermesManagedAdapter({ bin: { path: process.execPath, prefixArgs: [STAND_IN], needsShell: false }, dataDir: data, env: { ...process.env, AOS_FIXTURE_ROOT: root, ...env } });
  return { root, work, data, adapter, calls: () => read(path.join(root, 'calls.jsonl')) };
}
const spec = (cwd: string, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd, text: 'Please review.', config: { ...HERMES, mcp: ['events', 'github', 'remote'], accessContract: 10 }, toolBridge: BRIDGE, mcpServers: DEFS, ...extra });

describe('Local · Hermes on the stand-in: the servers in session/new and session/load', () => {
  it('hands a stdio server after the bridge, leaves out a transport Hermes did not declare and says which, in new and load alike', async () => {
    const { work, data, adapter, calls } = standIn();
    const r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    const github = { name: 'github', command: 'github-mcp.exe', args: ['--stdio'], env: [{ name: 'GITHUB_TOKEN', value: SECRET }] };
    expect(calls().find((c) => c.new).new.mcpServers).toEqual([ACP_BRIDGE, github]);
    expect(r.diagnostics()).toContain('Not handed to Hermes: remote (http), events (sse). Hermes did not declare http or sse servers in its ACP answer, so only a stdio server reaches it (handed: github).');
    expect(r.policy()).toMatchObject({ runtime: { mcpServers: ['agentic_os_tools', 'github'], mcpLeftOut: ['remote (http: not declared)', 'events (sse: not declared)'] } });
    // stdio is said as every ACP agent's, never as a transport Hermes declared (review of 2026-11-11); this turn's bridge has
    // none of the app's tools (the spec gives it none), which it says
    expect(r.policy().enforcement.join(' ')).toMatch(/the MCP servers passed are Lattice Aspect's own tool bridge \(agentic_os_tools\), with none of Lattice Aspect's tools this turn, handed so the list is never empty: .*, and the ones its permissions name, read and act: github over stdio, which every ACP agent takes;/);
    expect(r.policy().enforcement.join(' ')).not.toMatch(/transport Hermes declared/);
    expect(r.policy().limitations.join(' ')).toMatch(/Hermes asks before one of their tool calls only if it chooses to.*No real reply has confirmed yet.*can't turn those off/);
    expect(r.policy().limitations).toContain(HERMES_MCP_RESUME);
    expect(readHermesCapabilities(data)).toMatchObject({ mcp: { http: false, sse: false } });
    // no secret value in anything the adapter reported (events, the effective policy)
    for (const text of [JSON.stringify(r.events), JSON.stringify(r.policy())]) { expect(text).not.toContain(SECRET); expect(text).not.toContain(SECRET2); }
    // resumed: the same servers through session/load
    const id = calls().find((c) => c.new).sessionId;
    const again = adapter.start(spec(work, { nativeId: id }), recorder().sink);
    try { expect(await again.done).toMatchObject({ state: 'finished' }); } finally { await again.close(); }
    expect(calls().find((c) => c.load).load).toEqual({ sessionId: id, cwd: work, mcpServers: [ACP_BRIDGE, github] });
  }, 90_000);

  it('hands http and sse servers in ACP\'s shapes when Hermes declares them', async () => {
    const { work, data, adapter, calls } = standIn({ AOS_HERMES_MCP: 'http,sse' });
    const r = recorder();
    const handle = adapter.start(spec(work), r.sink);
    try { expect(await handle.done).toMatchObject({ state: 'finished' }); } finally { await handle.close(); }
    expect(calls().find((c) => c.new).new.mcpServers).toEqual([ACP_BRIDGE, { name: 'github', command: 'github-mcp.exe', args: ['--stdio'], env: [{ name: 'GITHUB_TOKEN', value: SECRET }] }, { type: 'http', name: 'remote', url: 'https://mcp.example.com/mcp', headers: [{ name: 'Authorization', value: `Bearer ${SECRET2}` }] }, { type: 'sse', name: 'events', url: 'https://events.example.com/sse', headers: [] }]);
    expect(r.diagnostics().filter((d) => d.startsWith('Not handed'))).toEqual([]);
    expect(r.policy().runtime.mcpLeftOut).toBeUndefined();
    expect(r.policy().enforcement.join(' ')).toMatch(/read and act: github over stdio, which every ACP agent takes; remote \(http\), events \(sse\) in a transport Hermes's ACP answer declared;/);
    expect(readHermesCapabilities(data)).toMatchObject({ mcp: { http: true, sse: true } });
  }, 90_000);

  it('a refusal that repeats the servers it was sent reaches the conversation with their secret values hidden, in its error and in its signal', async () => {
    for (const mode of ['mcpecho', 'mcpecho-limit']) {
      const { work, adapter } = standIn({ AOS_HERMES_MODE: mode, AOS_HERMES_MCP: 'http,sse' });
      const handle = adapter.start(spec(work, { toolBridge: undefined }), recorder().sink);
      const out = await handle.done; await handle.close();
      expect(out.state, mode).toBe('failed');
      expect(out.error, mode).toMatch(/MCP servers .*\[hidden\]/);
      // the signal a limit is recognised from carries the same words, hidden the same way (review of 2026-11-11)
      expect(out.signal, mode).toMatchObject({ code: '-32603', words: expect.stringMatching(mode === 'mcpecho' ? /^could not start MCP servers .*\[hidden\]/ : /^rate limit exceeded while starting MCP servers .*\[hidden\]/) });
      for (const text of [out.error ?? '', JSON.stringify(out.signal)]) { expect(text, mode).not.toContain(SECRET); expect(text, mode).not.toContain(SECRET2); }
    }
  }, 90_000);

  it('refuses a list beyond Hermes\'s own limit of 16 servers before it is sent', async () => {
    const { work, adapter, calls } = standIn();
    const many = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`s${i}`, { type: 'stdio' as const, command: 'x.exe' }]));
    const handle = adapter.start(spec(work, { mcpServers: many, config: { ...HERMES, mcp: [MCP_EVERY], accessContract: 10 } }), recorder().sink);
    const out = await handle.done; await handle.close();
    expect(out).toMatchObject({ state: 'failed', error: expect.stringMatching(/^Hermes takes at most 16 MCP servers in a conversation, .*: its own limits\. This agent names 16 of your servers through "every server", so this turn would hand Hermes 17 with Lattice Aspect's tool bridge\. Name fewer servers in this agent's permissions\. Nothing was sent\.$/) });
    expect(calls().filter((c) => c.new || c.load)).toEqual([]);
  }, 90_000);
});

describe('Local · Hermes through the service, on the stand-in', () => {
  /** The app, its own managed service with the stand-in Hermes as its Local runtime, and the owner's configurations where the
   * app reads them for a stand-in (data/stand-in-tools). */
  function app(env: Record<string, string> = {}, dataDir?: string, opts: { vault?: boolean; noAppTools?: boolean } = {}) {
    const h = testApp({ ...(dataDir ? { dataDir } : {}), ...(opts.vault ? { vault: true, vaultFiles: { 'Note.md': '# A note\n' } } : {}) }); void h.ctx.rooms.stop();
    const root = tmpDir('aos-hermes-mcp-svc-');
    writeSources(path.join(h.config.dataDir, 'stand-in-tools'));
    const hermes = new HermesManagedAdapter({ bin: { path: process.execPath, prefixArgs: [STAND_IN], needsShell: false }, dataDir: h.config.dataDir, env: { ...process.env, AOS_FIXTURE_ROOT: root, ...env } });
    // each start: how many hand-over records there were, and the app's tools its turn carries (on the bridge, for Hermes)
    const atStart: number[] = [], tools: string[][] = [];
    const local: RuntimeAdapter = { id: 'local', start: (s, sink) => { atStart.push(h.ctx.trust.audit.readConnections({ for: `agent:${s.osId}` }).records.length); tools.push(s.hostTools?.specs.map((t) => t.name) ?? []); return hermes.start(s, sink); } };
    const managed = h.ctx.agents.managed!;
    const deps = (managed as unknown as { deps: { adapters?: Record<string, RuntimeAdapter>; turnTools?: unknown; hostTools?: unknown } }).deps;
    deps.adapters = { ...(deps.adapters ?? {}), local };
    // no tool of the app's for any turn (the service's source of them, app.ts turnTools, taken away). Since 2026-11-23 a
    // Hermes turn always has Local models' reading tool, the Local runtime being part of that module (docs/MODULES.md), so
    // this is how a turn with none of them is reached here, as a conversation of a shared run that is over has none
    if (opts.noAppTools) deps.hostTools = undefined;
    cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
    const make = (extra: Partial<ManagedConfig> = {}) => managed.create({ provider: 'local', title: 'Hermes reviewer', idempotencyKey: randomUUID(), config: { ...HERMES, ...extra } as ManagedConfig });
    const turn = async (id: string) => {
      const submitted = await managed.send(id, { idempotencyKey: randomUUID(), text: 'Please review the README.' }).catch(() => undefined);
      await waitFor(() => (['finished', 'failed', 'unknown', 'interrupted'].includes(managed.get(id).execution) || undefined), 60_000);
      // A final reply can precede process exit. Wait for this turn's release before reconfiguring or resuming it.
      if (managed.get(id).execution === 'finished') {
        expect(submitted).toBeDefined();
        await waitFor(() => {
          const record = managed.custody.get(id);
          return record?.actionId === submitted!.id && record.state === 'released' || undefined;
        }, 60_000);
      }
      const action = (managed as unknown as { state: { actions: Array<{ sessionId: string; delivery: string; error?: string }> } }).state.actions.filter((a) => a.sessionId === id).at(-1)!;
      return { execution: managed.get(id).execution, error: action.error ?? '' };
    };
    // what the last session/new or session/load (a resumed turn) was sent
    const servers = () => { const last = read(path.join(root, 'calls.jsonl')).filter((c) => c.new || c.load).at(-1); return ((last?.new ?? last?.load)?.mcpServers ?? []) as Array<{ name: string }>; };
    // what each session/new and session/load was sent, in order, by name
    const lists = () => read(path.join(root, 'calls.jsonl')).filter((c) => c.new || c.load).map((c) => ({ load: !!c.load, names: ((c.new ?? c.load).mcpServers as Array<{ name: string }>).map((s) => s.name) }));
    // takes its servers off (extra: another set, the owner's own confirmation given for one it adds)
    const off = (id: string, extra: Partial<ManagedConfig> = {}) => managed.configure(id, managed.get(id).configVersion, { ...managed.get(id).config, mcp: undefined, ...extra } as ManagedConfig, true);
    return { h, root, managed, deps, make, turn, servers, lists, off, atStart, tools, calls: () => read(path.join(root, 'calls.jsonl')) };
  }

  it('sends Hermes the actual working directory on fresh and resumed file turns and preserves the original message', async () => {
    const w = app();
    const agent = w.make({});
    for (let n = 1; n <= 2; n++) {
      expect((await w.turn(agent.id)).execution).toBe('finished');
      const prompts = w.calls().filter(c => typeof c.prompt === 'string');
      expect(prompts).toHaveLength(n);
      const text = String(prompts.at(-1)!.prompt);
      expectHermesPrompt({ cwd: agent.cwd, text }, 'Please review the README.');
      const sent = w.managed.snapshot(agent.id).actions.filter(a => a.kind === 'send');
      expect(sent.at(-1)?.text).toBe('Please review the README.');
    }
  }, 60_000);

  it('hands the server named, records the hand-over before the turn starts, and Connections lists the agent as its user', async () => {
    const w = app();
    const agent = w.make({ mcp: ['github'] });
    expect(agent.config.accessContract).toBe(10);
    expect((await w.turn(agent.id)).execution).toBe('finished');
    expect(w.servers().find((s) => s.name === 'github')).toEqual({ name: 'github', command: 'github-mcp.exe', args: [], env: [{ name: 'GITHUB_TOKEN', value: SECRET }] });
    // the bridge is still there whenever the turn has Agentic OS's tools: it comes first and is the only other server
    expect(w.servers().map((s) => s.name).filter((n) => n !== 'github').every((n) => n === 'agentic_os_tools')).toBe(true);
    // recorded before the runtime was started, naming the server of the configuration it came from
    expect(w.atStart).toEqual([1]);
    expect(w.h.ctx.trust.audit.readConnections({ for: `agent:${agent.id}` }).records[0]).toMatchObject({ kind: 'connection', action: 'hand', outcome: 'allowed', connections: [{ id: 'mcp:claude:github', level: 'act', basis: 'own-permissions' }] });
    const rows = mcpGroup(w.h.ctx).servers;
    const user = (runtime: string, name: string) => rows.find((s) => s.runtime === runtime && s.name === name)?.users.find((u) => u.id === agent.id);
    expect(user('claude', 'github')).toEqual({ id: agent.id, title: 'Hermes reviewer', level: 'act', every: false, applies: true, note: 'Local · Hermes: handed through ACP when a turn starts.' });
    // the Codex and Gemini servers of that name are not what it is handed
    expect(user('codex', 'github')).toBeUndefined();
    expect(user('antigravity', 'github')).toBeUndefined();
  }, 120_000);

  it('Off and no permission hand none of your servers and record nothing; the app\'s own tool bridge goes exactly when an app tool does; a server taken away is dropped from the resumed conversation, which is kept on the bridge (no vault)', async () => {
    // "hand nothing" is about your servers; the app's own tools are granted by the agent's access, separately. With every
    // module on (the test app's default) the turn has the reading tools of Image and video and Local models, and with its
    // network On their two that read Hugging Face (shared/local-agent-tools.ts; docs/LOCAL-MEDIA.md, "For agents"), so the
    // bridge carries exactly those, new and resumed; nothing that changes the PC (a reviewer below Trusted)
    const on = app();
    const reader = on.make();
    expect((await on.turn(reader.id)).execution).toBe('finished');
    expect((await on.turn(reader.id)).execution).toBe('finished');
    // Ordinary turns also have the workspace catalog and show_question, in that order.
    const reading = ['media_models', 'local_models_status', 'local_models_search', 'local_models_open', 'local_models_compare', 'lattice_app', 'show_question'];
    expect(on.tools).toEqual([reading, reading]);
    expect(on.lists()).toEqual([{ load: false, names: ['agentic_os_tools'] }, { load: true, names: ['agentic_os_tools'] }]);
    expect(on.managed.get(reader.id).effective!.enforcement.join(' ')).toMatch(/the only MCP server passed is Lattice Aspect's own tool bridge \(agentic_os_tools\), each call decided by Lattice Aspect for this agent/);
    // and nothing of it is a use of your servers: no hand-over recorded, none marked as handed, no Connections row
    expect(on.managed.get(reader.id).binding.ownerMcp).toBeUndefined();
    expect(on.h.ctx.trust.audit.readConnections({ for: `agent:${reader.id}` }).records).toEqual([]);
    expect(mcpGroup(on.h.ctx).servers.flatMap((s) => s.users).filter((u) => u.id === reader.id)).toEqual([]);
    // with no tool of the app's for its turns: no bridge unless one is kept for the conversation
    const w = app({}, undefined, { noAppTools: true });
    const plain = w.make();
    expect((await w.turn(plain.id)).execution).toBe('finished');
    expect((await w.turn(plain.id)).execution).toBe('finished');
    expect(w.tools).toEqual([[], []]);
    // never handed one of yours: new and resumed are sent nothing, as before (an existing agent is unchanged)
    expect(w.lists()).toEqual([{ load: false, names: [] }, { load: true, names: [] }]);
    expect(w.managed.get(plain.id).binding.ownerMcp).toBeUndefined();
    expect(w.h.ctx.trust.audit.readConnections({ for: `agent:${plain.id}` }).records).toEqual([]);
    const named = w.make({ mcp: ['github'] });
    expect((await w.turn(named.id)).execution).toBe('finished');
    expect(w.lists().at(-1)).toEqual({ load: false, names: ['github'] });
    expect(w.managed.get(named.id).binding.ownerMcp).toBe(true);
    // taken away: Hermes keeps a resumed conversation's servers when it is sent an empty list (its own code), so the turn is
    // sent the tool bridge alone, never an empty list (review of 2026-11-11, must-fix 1); this test asserted the empty load
    w.off(named.id);
    expect((await w.turn(named.id)).execution).toBe('finished');
    expect(w.lists().at(-1)).toEqual({ load: true, names: ['agentic_os_tools'] });
    const policy = w.managed.get(named.id).effective!;
    expect(policy.runtime.mcpServers).toEqual(['agentic_os_tools']);
    expect(policy.enforcement.join(' ')).toMatch(/the only MCP server passed is Lattice Aspect's own tool bridge \(agentic_os_tools\), with none of Lattice Aspect's tools this turn, handed so the list is never empty: Hermes keeps the servers of a conversation it resumes when it is sent none/);
    expect(policy.limitations).toContain(HERMES_MCP_RESUME);
    // the record and Connections say nothing is handed, and that is now what Hermes is sent
    expect(w.h.ctx.trust.audit.readConnections({ for: `agent:${named.id}` }).records[0]).toMatchObject({ action: 'hand', connections: [] });
    expect(mcpGroup(w.h.ctx).servers.flatMap((s) => s.users).filter((u) => u.id === named.id)).toEqual([]);
    // and every later turn of that conversation too
    expect((await w.turn(named.id)).execution).toBe('finished');
    expect(w.lists().at(-1)).toEqual({ load: true, names: ['agentic_os_tools'] });
  }, 180_000);

  it('with your vault, the bridge carries its tools, and a server taken away is dropped from the resumed conversation the same way', async () => {
    const w = app({}, undefined, { vault: true });
    const named = w.make({ mcp: ['github'] });
    expect((await w.turn(named.id)).execution).toBe('finished');
    expect(w.lists().at(-1)).toEqual({ load: false, names: ['agentic_os_tools', 'github'] });
    w.off(named.id);
    expect((await w.turn(named.id)).execution).toBe('finished');
    expect(w.lists().at(-1)).toEqual({ load: true, names: ['agentic_os_tools'] });
    // its own tools this time: the bridge is said as it always was
    expect(w.managed.get(named.id).effective!.enforcement.join(' ')).toMatch(/the only MCP server passed is Lattice Aspect's own tool bridge \(agentic_os_tools\), each call decided by Lattice Aspect for this agent/);
  }, 180_000);

  it('where the bridge cannot be made, a resumed conversation that was handed a server is not started while nothing of yours would reach Hermes', async () => {
    const w = app();
    w.deps.turnTools = undefined;
    const named = w.make({ mcp: ['github'] });
    expect((await w.turn(named.id)).execution).toBe('finished');
    expect(w.lists()).toEqual([{ load: false, names: ['github'] }]);
    w.off(named.id);
    const started = w.atStart.length, sent = w.calls().length;
    const r = await w.turn(named.id);
    expect(r.execution).toBe('failed');
    expect(r.error).toContain(HERMES_MCP_KEPT);
    expect(HERMES_MCP_KEPT).toMatch(/so the reply wasn't started: Hermes could still have a server you've taken away\. Start a new Hermes agent with these permissions to go on without it\.$/);
    // refused before Hermes was started or anything was sent
    expect(w.atStart.length).toBe(started);
    expect(w.calls().length).toBe(sent);
    // a stdio server still named reaches it, so its list is not empty and the turn runs, without the other
    w.off(named.id, { mcp: ['wiki'] });
    expect((await w.turn(named.id)).execution).toBe('finished');
    expect(w.lists().at(-1)).toEqual({ load: true, names: ['wiki'] });
  }, 180_000);

  it('every server beyond Hermes\'s own limit of 16 is refused before the hand-over is recorded or Hermes is started', async () => {
    const w = app();
    const file = path.join(w.h.config.dataDir, 'stand-in-tools', 'claude', '.claude.json');
    const own = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers: Record<string, unknown> };
    for (let i = 0; i < 17; i++) own.mcpServers[`extra${i}`] = { type: 'stdio', command: `extra${i}.exe` };
    fs.writeFileSync(file, JSON.stringify(own));
    const every = w.make({ mcp: [MCP_EVERY] });
    const r = await w.turn(every.id);
    expect(r.execution).toBe('failed');
    expect(r.error).toMatch(/^Hermes takes at most 16 MCP servers in a conversation, their definitions at most 64 KB \(65,536 characters as it writes them\): its own limits\. This agent names 23 of your servers through "every server", so this turn would hand Hermes 20\. Name fewer servers in this agent's permissions\. Nothing was started\.$/);
    expect(w.atStart).toEqual([]);
    expect(w.calls()).toEqual([]);
    expect(w.h.ctx.trust.audit.readConnections({ for: `agent:${every.id}` }).records).toEqual([]);
  }, 120_000);

  it('a refusal that repeats the servers, with or without words that name a limit, carries no secret value of any server, the app\'s own tool bridge\'s included, into the error, the limit, Carry On or a handoff, and reads [hidden] where one was repeated in the words kept', async () => {
    // today's entries: the turn has the reading tools of Image and video and Local models, so the app's tool bridge is
    // handed first and its command and arguments fill the 200 characters a refusal's error keeps; with no tool of the
    // app's for the turn github's definition comes first, its value inside those 200
    for (const [mode, bridged] of [['mcpecho', true], ['mcpecho-limit', true], ['mcpecho', false], ['mcpecho-limit', false]] as const) {
      const label = `${mode}${bridged ? '' : ', no tool of the app\'s'}`;
      const w = app({ AOS_HERMES_MODE: mode }, undefined, { noAppTools: !bridged });
      const agent = w.make({ mcp: ['github'] });
      const r = await w.turn(agent.id);
      expect(r.execution, label).toBe('failed');
      // what the stand-in was sent and repeated (its own log, outside the data folder)
      const sent = w.calls().find((c) => c.echoed).mcpServers as Array<{ name: string; command?: string; args?: string[]; env?: Array<{ name: string; value: string }> }>;
      expect(sent.map((s) => s.name), label).toEqual(bridged ? ['agentic_os_tools', 'github'] : ['github']);
      // the app's own entry as the service makes it (service.ts toolBridge): this Node, its bridge entry, and an environment
      // whose one secret is the session's (turn-tools.ts); the rest are the platform's variables, blanked ones, its options
      const own = sent.find((s) => s.name === 'agentic_os_tools');
      const token = own?.env?.find((e) => e.name === TURN_TOOLS_TOKEN_ENV)?.value;
      if (bridged) {
        expect(own, label).toMatchObject({ command: process.execPath, args: expect.arrayContaining(['--turn-tools']) });
        expect(token, label).toMatch(/^[a-f0-9]{64}$/);
        expect(bridgeSecretValues({ ...BRIDGE, env: Object.fromEntries(own!.env!.map((e) => [e.name, e.value])) }), label).toEqual([token]);
      }
      const values = [SECRET, SECRET2, ...(token ? [token] : [])];
      // the words it refused with, and the same with each value replaced, as a reader who knows them expects them shown
      const words = `${mode === 'mcpecho-limit' ? 'rate limit exceeded while starting' : 'could not start'} MCP servers ${JSON.stringify(sent)}`;
      const shown = values.reduce((t, v) => t.split(v).join('[hidden]'), words);
      // the error keeps 200 characters, replaced first (acp-turn.ts AcpClient), then home-path scrubbed (service.ts safeDiagnostic)
      expect(r.error, label).toBe(diagnosticPrivacy(`The runtime refused the request (-32603): ${shown.slice(0, 200)}`, os.homedir()));
      if (bridged) expect(shown.slice(0, 200), label).toBe(words.slice(0, 200));
      else expect(r.error, label).toContain('[hidden]');
      // the limit keeps the signal's words (600 characters, replaced first) to its own 400 (shared/limits.ts)
      const found = w.managed.limitOf(agent.id);
      const kept = shown.slice(0, 600).replace(/\s+/g, ' ').trim();
      if (mode === 'mcpecho') expect(found, label).toBeUndefined();
      else expect(found?.limit, label).toMatchObject({ kind: 'rate', basis: 'words', words: kept.length > LIMIT_WORDS_MAX ? `${kept.slice(0, LIMIT_WORDS_MAX - 1)}…` : kept });
      if (mode === 'mcpecho-limit' && !bridged) expect(found?.limit.words, label).toContain('[hidden]');
      // the handoff a Carry On writes quotes the limit's words (carry-on.ts): built here from what was kept
      const draft = buildCarryOnDraft({ ref: 'ref', source: { title: 'Hermes reviewer', runtime: 'Local · Hermes', sessionId: agent.id }, stopped: 'It stopped at a rate limit.', ...(found?.limit.words ? { stoppedWords: found.limit.words } : {}), asked: [], events: [], files: [], receiver: 'Claude', budget: 8000 });
      if (found) expect(draft.text, label).toContain('Its runtime\'s own words for the stop (quoted)');
      const answers = await Promise.all([`/api/managed/sessions/${agent.id}`, `/api/managed/sessions/${agent.id}/carry-on`, '/api/managed/status', '/api/activity/feed'].map(async (route) => JSON.stringify((await call(w.h.app, 'GET', route)).json ?? '')));
      const visit = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => { const abs = path.join(d, e.name); return e.isDirectory() ? (e.name === 'stand-in-tools' ? [] : visit(abs)) : [abs]; });
      const files = visit(w.h.config.dataDir).map((f) => fs.readFileSync(f).toString('latin1'));
      for (const text of [r.error, JSON.stringify(found ?? null), draft.text, ...answers, ...files]) for (const v of values) expect(text.includes(v), label).toBe(false);
    }
  }, 240_000);

  it('a hand-over that cannot be recorded ends the turn as not started, and Hermes is never run', async () => {
    const w = app();
    const agent = w.make({ mcp: ['github'] });
    fs.mkdirSync(w.h.ctx.trust.audit.file, { recursive: true });
    const r = await w.turn(agent.id);
    expect(r.execution).toBe('failed');
    expect(r.error).toMatch(/could not be written \(a folder stands where its file should be\), so nothing was handed over\. Nothing was started\./);
    expect(w.atStart).toEqual([]);
    expect(w.calls()).toEqual([]);
  }, 120_000);

  it('no secret value reaches a file of the data folder, the record, Live Activity or an API answer; a transport not declared is said in the conversation and in Connections', async () => {
    const w = app();
    const every = w.make({ mcp: [MCP_EVERY] });
    expect((await w.turn(every.id)).execution).toBe('finished');
    // Hermes received the stdio definitions whole (its own log, outside the data folder), each usable name once...
    expect(JSON.stringify(w.servers())).toContain(SECRET);
    expect(w.servers().map((s) => s.name).filter((n) => n !== 'agentic_os_tools')).toEqual(['github', 'notes', 'wiki']);
    // ...and the remote ones it did not declare were left out, said in the conversation
    const said = w.managed.snapshot(every.id).events.filter((e) => e.kind === 'diagnostic').map((e) => e.text).join(' ');
    expect(said).toContain('Not handed to Hermes: cloud (http), inline (http), remote (http). Hermes did not declare http servers in its ACP answer, so only a stdio server reaches it (handed: github, notes, wiki).');
    // the record says it before the turn, without a secret
    expect(w.h.ctx.trust.audit.readConnections({ for: `agent:${every.id}` }).records[0]).toMatchObject({ reason: expect.stringMatching(/Local · Hermes is handed .*remote \(http\).* only if its ACP answer declares that transport/) });
    // Connections: the remote server's Hermes user does not apply while Hermes's last answer did not declare http
    const remote = mcpGroup(w.h.ctx).servers.find((s) => s.runtime === 'claude' && s.name === 'remote')!.users.find((u) => u.id === every.id);
    expect(remote).toMatchObject({ level: 'act', every: true, applies: false, note: expect.stringMatching(/^Local · Hermes: handed through ACP only when Hermes declares http servers in its answer; its last answer \(\d{4}-\d\d-\d\d\) did not\.$/) });
    // every file the app keeps, outside the owner's own configurations
    const visit = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => { const abs = path.join(d, e.name); return e.isDirectory() ? (e.name === 'stand-in-tools' ? [] : visit(abs)) : [abs]; });
    const files = visit(w.h.config.dataDir);
    expect(files.length).toBeGreaterThan(3);
    for (const f of files) { const text = fs.readFileSync(f).toString('latin1'); expect(text.includes(SECRET), f).toBe(false); expect(text.includes(SECRET2), f).toBe(false); }
    for (const route of ['/api/managed/status', `/api/managed/sessions/${every.id}`, '/api/connections', '/api/trust/audit?kind=connection', '/api/managed/mcp/local', '/api/activity/feed']) {
      const res = await call(w.h.app, 'GET', route);
      const text = JSON.stringify(res.json ?? '');
      expect(text.includes(SECRET), route).toBe(false);
      expect(text.includes(SECRET2), route).toBe(false);
    }
  }, 120_000);

  it('an Orchestrator\'s tools and the gateway can grant no server', async () => {
    // the Orchestrator's configure_agent and create_agent take no server: a name sent with them never reaches the call
    const tools = orchestratorTools({} as never, 't'.repeat(32), 'p1');
    const parse = (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.input.parse(args) as Record<string, unknown>;
    expect(parse('configure_agent', { agent: 'helper', mcp: ['github'], mcpRead: ['docs'] })).not.toHaveProperty('mcp');
    expect(parse('create_agent', { provider: 'local', model: 'hermes:default', handle: 'helper', title: 'Helper', role: 'review', mcp: ['github'] })).not.toHaveProperty('mcp');
    // the gateway's create_team takes no server either (its member is strict), and refuses Local · Hermes
    const w = app();
    const headers = { 'X-Agentic-OS-MCP-Delivery': deliveryKey(w.h.config.dataDir) };
    const before = w.managed.all().length;
    const member = { provider: 'local', title: 'Reviewer', handle: 'reviewer', role: 'review', model: 'hermes:default' };
    const withServer = await call(w.h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'hermes-mcp-team-0001', name: 'Servers', members: [{ ...member, mcp: ['github'] }] }, headers);
    expect(withServer.json?.created ?? false).toBe(false);
    const plain = await call(w.h.app, 'POST', '/api/platform/mcp/teams', { from: 'aura', requestId: 'hermes-mcp-team-0002', name: 'Servers', members: [member] }, headers);
    expect(plain.json).toMatchObject({ created: false, reason: expect.stringMatching(/Local · Hermes runs as you in Standard Local/) });
    expect(w.managed.all().length).toBe(before);
  }, 120_000);

  it('an existing Hermes agent, saved before this build, is unchanged: same configuration and contract, nothing handed or recorded', async () => {
    const first = app();
    const old = first.make({ policy: 'workspace' });
    expect(old.config.accessContract).toBe(3);
    await first.managed.shutdown(); first.managed.detachForQuit(false);
    const again = app({}, first.h.config.dataDir);
    const now = again.managed.get(old.id);
    expect(now.config).toEqual(old.config);
    expect(again.h.ctx.trust.connectionFor(now, { id: 'mcp:local:github', of: 'mcp' }).level).toBe('off');
    expect(mcpGroup(again.h.ctx).servers.flatMap((s) => s.users).filter((u) => u.id === old.id)).toEqual([]);
    expect((await again.turn(old.id)).execution).toBe('finished');
    expect(again.servers().filter((s) => s.name !== 'agentic_os_tools')).toEqual([]);
    expect(again.h.ctx.trust.audit.readConnections({ for: `agent:${old.id}` }).records).toEqual([]);
    expect(again.managed.get(old.id).config).toEqual(old.config);
  }, 120_000);
});
