import { fixtureProbeCustody } from './fixtures/opencode-probe-custody.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HermesManagedAdapter } from '../agents/managed/hermes.js';
import { GrokManagedAdapter } from '../agents/managed/grok.js';
import { OpenCodeManagedAdapter } from '../agents/managed/opencode.js';
import { acpHandedMcpServers, acpSecretValues, bridgeSecretValues } from '../agents/managed/acp-turn.js';
import { contextBridgeEnvironment } from '../agents/managed/runtime-environment.js';
import { TURN_TOOLS_TOKEN_ENV, TURN_TOOLS_URL_ENV } from '../agents/managed/tools-bridge.js';
import type { RuntimeAdapter, RuntimeSink, RuntimeSpec, ToolBridge } from '../agents/managed/contract.js';
import { tmpDir } from './helpers.js';

/**
 * A refusal an ACP runtime words with the servers it was handed in it (review of 2026-11-23). Local · Hermes and Grok hand
 * Lattice Aspect's own tool bridge first (agentic_os_tools, whose environment holds the session's or the turn's secret,
 * turn-tools.ts) and the owner's servers named for the agent after it. Every secret value of every one of them, the
 * bridge's included, is replaced with [hidden] before the words are cut (200 characters for the turn's error, 600 for the
 * signal a limit is recognised from, stored and quoted into Carry On and handoffs) or kept. Until then the bridge's secret
 * was not among the values hidden, Grok hid nothing, and the words were cut before the rest was hidden. Stand-ins only
 * (fixtures/fake-hermes.cjs, fixtures/fake-grok.cjs): no real runtime, server or gateway.
 */
const HERMES = path.join(__dirname, 'fixtures', 'fake-hermes.cjs');
const GROK = path.join(__dirname, 'fixtures', 'fake-grok.cjs');
const OPENCODE = path.join(__dirname, 'fixtures', 'fake-opencode.mjs');
const TOKEN = 'c4'.repeat(32), SECRET = 'acp-refusal-secret-0001';
const PREFIX = 'The runtime refused the request (-32603): ';
const GITHUB: NonNullable<RuntimeSpec['mcpServers']> = { github: { type: 'stdio', command: 'github-mcp.exe', args: ['--stdio'], env: { GITHUB_TOKEN: SECRET } } };
const read = (root: string) => { const f = path.join(root, 'calls.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; };
const openCodeRead = (root: string) => { const f = path.join(root, 'opencode-calls.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; };
const sink = (): RuntimeSink => ({ binding: () => undefined, acknowledged: () => undefined, event: () => undefined, messageCompleted: () => undefined, request: () => undefined, resolved: () => undefined, identified: () => undefined, runtimeVersion: () => undefined });
/** A bridge with the service's shape (service.ts toolBridge), its one argument padded to `pad` characters. */
const bridge = (pad: number): ToolBridge => ({ name: 'agentic_os_tools', command: 'node.exe', args: ['p'.repeat(pad)], env: { [TURN_TOOLS_TOKEN_ENV]: TOKEN }, folder: 'C:\\never-written\\bridge' });
function openCodeBridge(mode: string): ToolBridge {
  const prefix = `${mode === 'mcpecho-limit' ? 'rate limit exceeded while starting' : 'could not start'} plugin environment `;
  const out: ToolBridge = { ...bridge(197 - prefix.length), command: process.execPath, folder: tmpDir('aos-acp-secrets-opencode-bridge-') };
  expect(prefix.length + out.args[0]!.length).toBe(197);
  return out;
}
/** The words a stand-in refuses with in each mode, for the servers it was sent. */
const wordsOf = (mode: string, servers: unknown) => `${mode === 'mcpecho-limit' ? 'rate limit exceeded while starting' : 'could not start'} MCP servers ${JSON.stringify(servers)}`;
/** The bridge padded so its secret starts at character 197 of those words: the error's cut at 200 would split it. */
function straddling(mode: string): ToolBridge {
  const at = (b: ToolBridge) => wordsOf(mode, acpHandedMcpServers({ toolBridge: b, mcpServers: GITHUB }, {}).servers).indexOf(TOKEN);
  const b = bridge(197 - at(bridge(0)));
  expect(at(b)).toBe(197);
  return b;
}
/** Each value replaced, as a reader who knows them would expect the words to be shown. */
const shown = (text: string) => [TOKEN, SECRET].reduce((t, v) => t.split(v).join('[hidden]'), text);

type Run = { adapter: RuntimeAdapter; work: string; calls: () => any[] };
function hermes(mode: string): Run {
  const root = tmpDir('aos-acp-secrets-hermes-'), work = path.join(root, 'work'), data = path.join(root, 'data'); fs.mkdirSync(work); fs.mkdirSync(data);
  return { adapter: new HermesManagedAdapter({ bin: { path: process.execPath, prefixArgs: [HERMES], needsShell: false }, dataDir: data, env: { ...process.env, AOS_FIXTURE_ROOT: root, AOS_HERMES_MODE: mode } }), work, calls: () => read(root) };
}
function grok(mode: string): Run {
  const root = tmpDir('aos-acp-secrets-grok-'), work = path.join(root, 'work'); fs.mkdirSync(work);
  return { adapter: new GrokManagedAdapter({ path: process.execPath, prefixArgs: [GROK], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, AOS_GROK_MODE: mode }, path.join(root, 'home')), work, calls: () => read(root) };
}
const configs: Record<'hermes' | 'grok', RuntimeSpec['config']> = {
  hermes: { model: 'hermes:default', policy: 'review', access: 'standard', network: 'on', localRuntime: 'hermes', trustRuntime: true, mcp: ['github'], accessContract: 10 },
  grok: { model: 'grok-4.6', effort: 'high', policy: 'review', access: 'standard', approvals: 'ask', trustRuntime: true, mcp: ['github'] },
};
async function refused(runtime: 'hermes' | 'grok', mode: string, toolBridge: ToolBridge | undefined) {
  const r = (runtime === 'hermes' ? hermes : grok)(mode);
  const spec: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), cwd: r.work, text: 'Please review.', config: configs[runtime], protectedRoots: ['C:\\AgenticOS\\data'], mcpServers: GITHUB, ...(toolBridge ? { toolBridge } : {}) };
  const handle = r.adapter.start(spec, sink());
  const out = await handle.done; await handle.close();
  const sent = r.calls().find((c) => c.echoed)?.mcpServers;
  return { out, sent, words: wordsOf(mode, sent) };
}

describe('what counts as a secret in the servers an ACP turn hands', () => {
  it('the tool bridge\'s secret is its token; its platform variables, address, options and the variables it blanks are not; a name added later is', () => {
    const env: Record<string, string> = { ...contextBridgeEnvironment({ PATH: 'C:\\Windows\\System32;C:\\Users\\you\\bin', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\you', TEMP: 'C:\\Users\\you\\AppData\\Local\\Temp', windir: 'C:\\Windows' }), TSX_TSCONFIG_PATH: 'C:\\app\\tsconfig.server.json', [TURN_TOOLS_URL_ENV]: 'http://127.0.0.1:4871', [TURN_TOOLS_TOKEN_ENV]: TOKEN };
    // the variables contextBridgeEnvironment blanks (NODE_OPTIONS, OPENAI_API_KEY and the like) are there, empty
    expect(env.OPENAI_API_KEY).toBe('');
    const b: ToolBridge = { name: 'agentic_os_tools', command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\app\\dist\\server\\agents\\managed\\tools-bridge.js', '--turn-tools'], env, folder: 'C:\\never-written' };
    expect(bridgeSecretValues(b)).toEqual([TOKEN]);
    expect(bridgeSecretValues({ ...b, env: { ...env, SOME_LATER_KEY: 'later-value-0002' } })).toEqual([TOKEN, 'later-value-0002']);
    expect(bridgeSecretValues(undefined)).toEqual([]);
    // beside the owner's, longest first; the owner's bare flag and program are not values
    expect(acpSecretValues({ toolBridge: b, mcpServers: GITHUB })).toEqual([TOKEN, SECRET]);
  });
});

describe('a refusal that repeats the servers, on each ACP runtime: nothing of a secret value in its error or its signal', () => {
  for (const runtime of ['hermes', 'grok'] as const) {
    it(`${runtime}: the bridge's secret, split by the error's cut, leaves none of its characters; wholly inside the signal's words it reads [hidden], as the owner's value does`, async () => {
      for (const mode of ['mcpecho', 'mcpecho-limit']) {
        const b = straddling(mode);
        const { out, sent, words } = await refused(runtime, mode, b);
        expect(out.state, mode).toBe('failed');
        // what the stand-in was sent, and so repeated: the bridge first, then the owner's server, each value whole
        expect(sent.map((s: { name: string }) => s.name), mode).toEqual(['agentic_os_tools', 'github']);
        expect(words.indexOf(TOKEN), mode).toBe(197);
        expect(words, mode).toContain(SECRET);
        // the signal keeps 600 characters of the words (a limit's words, stored, shown in Carry On and quoted into a handoff),
        // every value in them hidden first: the whole token was there until 2026-11-23
        expect(out.signal, mode).toEqual({ code: '-32603', words: shown(words).slice(0, 600) });
        // replaced before the cut: the 200 characters kept end inside "[hidden]", with no character of the token left
        expect(out.error, mode).toBe(`${PREFIX}${words.slice(0, 197)}[hi`);
        for (const text of [out.error ?? '', JSON.stringify(out.signal)]) { expect(text, mode).not.toMatch(/c4c|4c4/); expect(text, mode).not.toContain(SECRET); }
      }
    }, 90_000);

    it(`${runtime}: with no bridge, the owner's server comes first and its value repeated in the kept words reads [hidden]`, async () => {
      for (const mode of ['mcpecho', 'mcpecho-limit']) {
        const { out, sent, words } = await refused(runtime, mode, undefined);
        expect(sent.map((s: { name: string }) => s.name), mode).toEqual(['github']);
        expect(words.length, mode).toBeLessThan(200);
        expect(out.error, mode).toBe(`${PREFIX}${shown(words)}`);
        expect(out.error, mode).toContain('[hidden]');
        expect(out.signal, mode).toEqual({ code: '-32603', words: shown(words) });
        expect(JSON.stringify(out), mode).not.toContain(SECRET);
      }
    }, 90_000);
  }

  it('opencode: hides bridge and owner-MCP values before refusal excerpts or signals are retained', async () => {
    for (const mode of ['mcpecho', 'mcpecho-limit']) {
      const root = tmpDir('aos-acp-secrets-opencode-'), work = path.join(root, 'work'), profile = path.join(root, 'profile'); fs.mkdirSync(work); fs.mkdirSync(profile);
      const adapter = new OpenCodeManagedAdapter({ bin: { path: process.execPath, prefixArgs: [OPENCODE, `--fixture-mode=${mode}`], needsShell: false, identityFiles: [OPENCODE] }, privateRoom: true, privateProfile: { path: profile, root, owned: true }, localRoute: { providerId: 'fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' }, testOnlyLauncher: true, conformanceFixture: true });
      const toolBridge = openCodeBridge(mode);
      const spec: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), cwd: work, openCodeProbeCustody: fixtureProbeCustody(), text: 'Please review.', config: { model: 'fixture/model', policy: 'review', access: 'standard', approvals: 'ask', network: 'on', trustRuntime: true }, protectedRoots: ['C:\\AgenticOS\\data'], mcpServers: GITHUB, toolBridge };
      const handle = adapter.start(spec, sink());
      const out = await handle.done; await handle.close();
      const calls = openCodeRead(root), opened = calls.find(call => call.new)?.new, marker = calls.find(call => call.initialize)?.bridgeOverlay;
      const overlay = { name: toolBridge.name, definition: { type: 'local', command: [toolBridge.command, ...toolBridge.args], environment: toolBridge.env, codemode: false } };
      const prefix = `${mode === 'mcpecho-limit' ? 'rate limit exceeded while starting' : 'could not start'} plugin environment ${toolBridge.args[0]}`;
      const words = `${prefix}${TOKEN} MCP servers ${JSON.stringify({ bridge: overlay, servers: opened.mcpServers })}`;
      expect(opened.mcpServers.map((server: { name: string }) => server.name), mode).toEqual(['github']);
      expect(marker, mode).toEqual({ name: 'agentic_os_tools', codemode: false, command: 2, environment: [TURN_TOOLS_TOKEN_ENV] });
      expect(words.indexOf(TOKEN), mode).toBe(197); expect(words, mode).toContain(SECRET);
      expect(out.state, mode).toBe('unknown');
      expect(out.error, mode).toBe(`${PREFIX}${shown(words).slice(0, 200)}`);
      expect(out.signal, mode).toEqual({ code: '-32603', words: shown(words).slice(0, 600) });
      for (const text of [out.error ?? '', JSON.stringify(out.signal)]) { expect(text, mode).not.toMatch(/c4c|4c4/); expect(text, mode).not.toContain(SECRET); }
    }
  }, 90_000);
});
