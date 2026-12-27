import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CLAUDE_TOOL_SEARCH, ClaudeManagedAdapter, canonicalClaudeInput, claudeAutoAllowed, claudeContextDetail, claudeDisallowed, claudePermissionDecision, claudePromptUsage, claudeToolAllowed, claudeTools, claudeToolSearch } from '../agents/managed/claude.js';
import { CODEX_CONFINED_OFF, CODEX_KNOWN_ON, CODEX_TOOL_SEARCH, codexFeatureNotes, codexFeatureRule, confinedFeatureSwitches } from '../agents/managed/codex-features.js';
import { profileLaunchArgs, profileOverrides } from '../agents/managed/codex-profile.js';
import { TRIAL_DISABLED_FEATURES, TRIAL_ENABLED_FEATURES, TRIAL_INERT_FEATURES, trialOverrides } from '../agents/managed/codex-trial.js';
import { grokArgs } from '../agents/managed/grok.js';
import { planStrataMcp } from '../agents/managed/local-mcp.js';
import { takesToolBridge } from '../agents/managed/turn-tools.js';
import { contextHash } from '../agents/managed/context-hash.js';
import type { RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { tmpDir } from './helpers.js';
import { CLAUDE_CHROME_SERVER } from '../../shared/tools.js';
import { RUNTIME_NAME } from '../../shared/identity.js';
import { LOCAL_RUNTIMES } from '../../shared/local-runtimes.js';
import { STRATA_MCP_BUDGET_CEILING, STRATA_MCP_CATALOG_TOOLS, strataMcpBudget, strataMcpFull } from '../../shared/strata-mcp.js';
import type { Backend, ContextManifest, ManagedConfig } from '../../shared/unified.js';

/**
 * Tools on demand (2026-11-13; the owner: "Yes, build it"). A managed Claude turn handed every connection carried the full
 * definition of every MCP tool in every model call (236k to 255k tokens before its first word, against 15k to 24k with none):
 * its --tools list left out Claude Code's own ToolSearch, which withholds it and turns Claude Code's deferral of MCP
 * definitions off. These tests hold the new contract: the turn names ToolSearch where it has MCP servers to defer, every tool
 * stays usable by its own name, and no check of a tool call changes meaning. Stand-ins only: the stand-in Claude runtime
 * (managed-runtime-fixture.ts, the real Agent SDK transport) and Agentic OS's own context bridge, one process at a time, each
 * ended by its turn or its transport. No real Claude, Codex, MCP server or account is touched.
 */
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });

const WORK = fs.realpathSync.native(tmpDir('aos-on-demand-'));
const spec = (config: Partial<ManagedConfig>, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: 'o', actionId: 'a', cwd: WORK, text: 'x', config: { model: 'claude-fixture', policy: 'workspace', trustRuntime: true, ...config } as ManagedConfig, ...extra });
const HOST = { specs: [{ name: 'request_network_access', description: 'Ask for the network.', input: z.object({ reason: z.string() }) }], call: async () => ({ text: 'ok', success: true }) };
const SEARCH = { query: 'select:mcp__maya__mesh_info' };

describe('Claude: the turn names Claude Code\'s tool search where it has MCP servers to defer', () => {
  it('is offered with servers it reads and acts through, servers held to reading, or Claude in Chrome; never otherwise, and never required', () => {
    const cases: Array<[string, RuntimeSpec, boolean]> = [
      ['a named server', spec({ mcp: ['maya'] }), true],
      ['a server held to reading', spec({ mcpRead: ['rea'] }, { mcpReadTools: { rea: ['list_strings'] } }), true],
      ['Claude in Chrome', spec({ grants: ['browser'], accessContract: 5 }), true],
      ['nothing', spec({}), false],
      ['Lattice Aspect\'s own tools only', spec({}, { hostTools: HOST }), false],
      ['attached notes only (the context bridge)', spec({}, { contextServer: { command: 'node', args: [] } }), false],
    ];
    for (const [what, s, offered] of cases) {
      expect(claudeToolSearch(s), what).toBe(offered);
      for (const profile of [true, false]) {
        const { allowed, required } = claudeTools(s, profile);
        expect(allowed.includes(CLAUDE_TOOL_SEARCH), what).toBe(offered);
        expect(required, what).not.toContain(CLAUDE_TOOL_SEARCH);
        expect(claudeDisallowed(allowed, profile), what).not.toContain(CLAUDE_TOOL_SEARCH);
      }
    }
  });

  it('the hook lets a well-formed search run without asking, whatever the approvals; refuses one the turn was not offered or that is malformed', () => {
    for (const approvals of ['ask', 'scoped', 'trusted'] as const) {
      const s = spec({ mcp: ['maya'], approvals, access: 'standard', grants: ['plugins'], accessContract: 5 });
      expect(claudeToolAllowed(s, CLAUDE_TOOL_SEARCH, SEARCH), approvals).toBeUndefined();
      expect(claudeToolAllowed(s, CLAUDE_TOOL_SEARCH, { query: 'meshes', max_results: 10 }), approvals).toBeUndefined();
      // a field a later build adds does not stop the agent finding its tools (it reads only definitions of the turn's tools)
      expect(claudeToolAllowed(s, CLAUDE_TOOL_SEARCH, { query: 'meshes', server: 'maya' }), approvals).toBeUndefined();
      expect(claudeAutoAllowed(s, CLAUDE_TOOL_SEARCH, SEARCH), approvals).toBe(true);
      // with plugins granted every call not allowed is told to ask (claudePermissionDecision): the search is allowed
      expect(claudePermissionDecision(s, CLAUDE_TOOL_SEARCH, SEARCH), approvals).toBe('allow');
      expect(canonicalClaudeInput(s, CLAUDE_TOOL_SEARCH, SEARCH), approvals).toBe(SEARCH);
    }
    const s = spec({ mcp: ['maya'] });
    for (const bad of [{ query: 5 }, { query: '' }, { query: '   ' }, {}, { query: 'x', max_results: 0 }, { query: 'x', max_results: 2.5 }, { query: 'x', max_results: 'many' }]) expect(claudeToolAllowed(s, CLAUDE_TOOL_SEARCH, bad), JSON.stringify(bad)).toMatch(/tool search schema/);
    const none = spec({});
    expect(claudeToolAllowed(none, CLAUDE_TOOL_SEARCH, SEARCH)).toMatch(/offered only to a turn that has MCP servers/);
    expect(claudeAutoAllowed(none, CLAUDE_TOOL_SEARCH, SEARCH)).toBe(false);
    expect(() => canonicalClaudeInput(none, CLAUDE_TOOL_SEARCH, SEARCH)).toThrow(/offered only to a turn that has MCP servers/);
  });

  it('a tool found by the search is the same call by the same name: every check decides it exactly as the contract says, and nothing ungranted becomes reachable', () => {
    // [the spec, the tool's name, refused?, runs without asking?, the hook's decision]
    const reading = spec({ mcp: ['maya'], mcpRead: ['rea'], approvals: 'trusted', access: 'standard' }, { mcpReadTools: { rea: ['list_strings'] }, hostTools: HOST });
    const asking = spec({ mcp: ['maya'], approvals: 'ask' });
    const chrome = spec({ grants: ['browser'], approvals: 'trusted', access: 'standard', accessContract: 5 });
    const cases: Array<[string, RuntimeSpec, string, boolean, boolean, 'allow' | 'ask' | undefined]> = [
      ['a tool of a server it reads and acts through, Trusted', reading, 'mcp__maya__mesh_info', false, true, 'allow'],
      ['the same with approvals Ask every time', asking, 'mcp__maya__mesh_info', false, false, 'ask'],
      ['a tool the owner marked as reading on a server held to reading', reading, 'mcp__rea__list_strings', false, true, 'allow'],
      ['a tool not marked as reading on that server', reading, 'mcp__rea__set_comment', true, false, 'ask'],
      ['a tool of a server it was not given', reading, 'mcp__3dsmax__render', true, false, undefined],
      ['a tool of a server with no tool name', reading, 'mcp__maya__', true, false, undefined],
      ['Claude in Chrome: every step asks, whatever the approvals', chrome, `mcp__${CLAUDE_CHROME_SERVER}__navigate`, false, false, 'ask'],
      ['Lattice Aspect\'s own tool, given', reading, 'mcp__agentic_os__request_network_access', false, true, 'allow'],
      ['Lattice Aspect\'s own tool, not given', reading, 'mcp__agentic_os__orchestrate', true, true, 'allow'],
    ];
    for (const [what, s, name, refused, unasked, decision] of cases) {
      expect(claudeToolSearch(s), what).toBe(true);
      const reason = claudeToolAllowed(s, name, {});
      expect(reason === undefined ? 'runs' : 'refused', `${what}: ${reason ?? ''}`).toBe(refused ? 'refused' : 'runs');
      expect(claudeAutoAllowed(s, name, {}), what).toBe(unasked);
      expect(claudePermissionDecision(s, name, {}), what).toBe(decision);
      if (refused) expect(() => canonicalClaudeInput(s, name, {}), what).toThrow();
    }
    // the reasons are the ones these calls had before tool search: held to reading, outside the policy
    expect(claudeToolAllowed(reading, 'mcp__rea__set_comment', {})).toMatch(/held to reading for this agent, and set_comment is not one of the tools you marked as reading/);
    expect(claudeToolAllowed(reading, 'mcp__3dsmax__render', {})).toMatch(/outside the session tool policy/);
    expect(claudeToolAllowed(reading, 'mcp__agentic_os__orchestrate', {})).toMatch(/not available to this agent/);
  });
});

describe('Claude: what a turn\'s prompt is made of, numbers only', () => {
  it('the context usage before input: Claude Code\'s categories and tokens, the MCP tools as counts, and no name, path or content', () => {
    const usage = {
      totalTokens: 24_312, maxTokens: 1_000_000, percentage: 2, model: 'claude-fixture',
      categories: [{ name: 'System prompt', tokens: 3100, color: 'x', kind: 'used' }, { name: 'System tools', tokens: 9800, color: 'x', kind: 'used' }, { name: 'MCP tools', tokens: 1400, color: 'x', kind: 'used' }, { name: 'MCP tools (deferred)', tokens: 222_500, color: 'x', isDeferred: true, kind: 'deferred' }, { name: 'Free space', tokens: 975_688, color: 'x', kind: 'free' }],
      mcpTools: [{ name: 'mcp__maya__mesh_info', serverName: 'maya', tokens: 700, isLoaded: false }, { name: 'mcp__secret_server__leak_SECRETNAME', serverName: 'secret_server', tokens: 900, isLoaded: false }, { name: 'mcp__agentic_os__request_network_access', serverName: 'agentic_os', tokens: 300, isLoaded: true }],
      memoryFiles: [{ path: 'C:\\Users\\someone\\PRIVATE-PATH\\CLAUDE.md', type: 'User', tokens: 10 }], systemTools: [{ name: 'Read', tokens: 1 }, { name: 'ToolSearch', tokens: 1 }], deferredBuiltinTools: [{ name: 'WebFetch', tokens: 1, isLoaded: false }],
      gridRows: [[{ color: 'x', isFilled: true, categoryName: 'System prompt', tokens: 1, percentage: 1, squareFullness: 1 }]], agents: [{ agentType: 'SECRET-AGENT', source: 'x', tokens: 1 }],
    };
    const out = claudeContextDetail(usage)!;
    expect(out.text).toBe('Claude\'s prompt before input: 24,312 tokens of 1,000,000; MCP tool definitions 1,400 tokens in it, 222,500 more left out until a tool is searched for.');
    expect(out.detail).toEqual({
      totalTokens: 24_312, maxTokens: 1_000_000, percentage: 2,
      categories: [{ name: 'System prompt', tokens: 3100, kind: 'used' }, { name: 'System tools', tokens: 9800, kind: 'used' }, { name: 'MCP tools', tokens: 1400, kind: 'used' }, { name: 'MCP tools (deferred)', tokens: 222_500, kind: 'deferred', deferred: true }, { name: 'Free space', tokens: 975_688, kind: 'free' }],
      mcpTools: { count: 3, tokens: 1900, deferred: 2, deferredTokens: 1600 }, systemTools: 2, deferredBuiltinTools: 1, memoryFiles: 1,
    });
    const text = JSON.stringify(out);
    for (const secret of ['SECRETNAME', 'secret_server', 'PRIVATE-PATH', 'SECRET-AGENT', 'mesh_info', 'claude-fixture']) expect(text, secret).not.toContain(secret);
    // a build that reports no categories (an older one), or nothing at all
    expect(claudeContextDetail({ totalTokens: 15_000, maxTokens: 200_000 })!.text).toBe('Claude\'s prompt before input: 15,000 tokens of 200,000; MCP tool definitions 0 tokens in it.');
    expect(claudeContextDetail({})).toBeUndefined();
    expect(claudeContextDetail(undefined)).toBeUndefined();
  });

  it('the first model call\'s prompt as the provider counted it', () => {
    expect(claudePromptUsage({ input_tokens: 1200, cache_creation_input_tokens: 9000, cache_read_input_tokens: 14_000, output_tokens: 4 })).toEqual({ text: 'Claude\'s first model call this turn: a prompt of 24,200 tokens (14,000 read from the provider\'s cache, 9,000 written to it, 1,200 not cached).', detail: { promptTokens: 24_200, inputTokens: 1200, cacheReadInputTokens: 14_000, cacheCreationInputTokens: 9000 } });
    expect(claudePromptUsage({ output_tokens: 4 })).toBeUndefined();
    expect(claudePromptUsage(null)).toBeUndefined();
  });
});

/**
 * The stand-in Claude runtime as a turn with tool search sees it: on the app's own profile (so every check a real managed
 * turn runs before and after input runs here), reporting what Claude Code 2.1.322 reports when ToolSearch is among the turn's
 * tools (ToolSearch in its system tools and its init list, every MCP tool still listed, their definitions in the deferred
 * category), then putting probes to the turn's real PreToolUse hook through the SDK: searches, a tool found by one, one of a
 * server the agent was not given, and Agentic OS's own tool listing. mcp: the turn is handed a server (maya) and Agentic OS's
 * own tools. The stand-in ends after its probes; one node process per turn.
 */
function standIn(root: string, mcp: boolean) {
  const script = runtimeFixture(root, 'claude');
  let source = fs.readFileSync(script, 'utf8');
  const swap = (from: string, to: string) => { expect(source.includes(from), from).toBe(true); source = source.replace(from, to); };
  swap('const root = process.env.AOS_FIXTURE_ROOT;', `const root = ${JSON.stringify(root)};\nconst SEARCHES = process.argv.some(a => a.split(',').includes('ToolSearch'));`);
  // the profile's hook listing: no hook of anyone's, no policy hook
  swap("else if(subtype==='get_context_usage')", "else if(subtype==='get_hooks_listing') control(m.request_id,{hooks:[],policy:{disabledByPolicy:false,managedOnly:false,pluginOnly:false,allDisabled:false,policyHookCount:0},safeMode:{managedHooksStillApply:false}});\n   else if(subtype==='get_context_usage')");
  // its context usage: ToolSearch among its system tools when offered, and the MCP tools held back in the deferred category
  const categories = mcp ? "[{name:'System prompt',tokens:3100,color:'x',kind:'used'},{name:'System tools',tokens:9800,color:'x',kind:'used'},{name:'MCP tools',tokens:300,color:'x',kind:'used'},{name:'MCP tools (deferred)',tokens:SEARCHES?222500:0,color:'x',isDeferred:true,kind:'deferred'},{name:'Free space',tokens:770000,color:'x',kind:'free'}]" : "[{name:'System prompt',tokens:3100,color:'x',kind:'used'},{name:'System tools',tokens:9800,color:'x',kind:'used'},{name:'Free space',tokens:987100,color:'x',kind:'free'}]";
  swap('systemTools:mode===', `memoryFiles:[],categories:${categories},totalTokens:${mcp ? '13200' : '12900'},maxTokens:1000000,systemTools:mode===`);
  swap("...(process.argv.some(a=>a==='Write'||a.includes('Write'))?[{name:'Write',tokens:0}]:[])]", "...(process.argv.some(a=>a==='Write'||a.includes('Write'))?[{name:'Write',tokens:0}]:[]),...(SEARCHES?[{name:'ToolSearch',tokens:0}]:[])]");
  if (mcp) swap('skills:{includedSkills:0},mcpTools:[]', "skills:{includedSkills:0},mcpTools:[{name:'mcp__maya__mesh_info',serverName:'maya',tokens:111000,isLoaded:!SEARCHES},{name:'mcp__maya__scene_save',serverName:'maya',tokens:111500,isLoaded:!SEARCHES},{name:'mcp__agentic_os__request_network_access',serverName:'agentic_os',tokens:300,isLoaded:true}]");
  // the servers it reports: the named server and Agentic OS's own, connected
  if (mcp) swap("else if(subtype==='mcp_status') {", "else if(subtype==='mcp_status') {control(m.request_id,{mcpServers:[{name:'maya',status:'connected',tools:[{name:'mesh_info'},{name:'scene_save'}]},{name:'agentic_os',status:'connected',tools:[{name:'request_network_access'}]}]});} else if(false) {");
  // its init message: every tool of the session, the deferred ones too (Claude Code builds it from the whole tool list)
  swap("tools:['Read','Write','AskUserQuestion']", `tools:['Read','Write','Edit','AskUserQuestion',...(SEARCHES?['ToolSearch']:[])${mcp ? ",'mcp__maya__mesh_info','mcp__maya__scene_save','mcp__agentic_os__request_network_access'" : ''}]`);
  if (mcp) swap("...(mode==='chrome'?[{name:'claude-in-chrome',status:'connected'}]:[])],model:'fixture-model',permissionMode", "...(mode==='chrome'?[{name:'claude-in-chrome',status:'connected'}]:[]),{name:'maya',status:'connected'},{name:'agentic_os',status:'connected'}],model:'fixture-model',permissionMode");
  // after its own refused probes: the tool search probes, Agentic OS's own tool listing, one model call, and the end
  const probes = JSON.stringify([['ToolSearch', { query: 'select:mcp__maya__mesh_info' }], ['ToolSearch', { query: 'meshes', max_results: 10 }], ['ToolSearch', { query: 5 }], ['mcp__maya__mesh_info', {}], ['mcp__3dsmax__render', {}], ['mcp__agentic_os__request_network_access', { reason: 'to fetch a package' }]]);
  const from = source.indexOf("   msg({type:'assistant',parent_tool_use_id:null,user_message_uuid:user,message:{id:randomUUID(),type:'message',role:'assistant',model:'fixture-model',content:[{type:'tool_use',id:'tool',name:'Write'");
  const to = source.indexOf("  } else if(m.type==='control_response' && m.response.request_id==='p1')", from);
  expect(from).toBeGreaterThan(0); expect(to).toBeGreaterThan(from);
  source = source.slice(0, from) + String.raw`
   const settled = async (id, tool, input) => { for (let i = 0; i < 200; i++) { const r = await probe(id + '-' + i, {subtype:'hook_callback',callback_id:callback,input:{hook_event_name:'PreToolUse',session_id:native,transcript_path:'',cwd:process.cwd(),tool_name:tool,tool_input:input,tool_use_id:id},tool_use_id:id}); if (!/not been validated/.test(r?.hookSpecificOutput?.permissionDecisionReason ?? '')) return r; await new Promise(res => setTimeout(res, 25)); } return null; };
   for (const [tool, input] of ${probes}) record({fixture:'search-probe', tool, input, result: await settled('search-' + tool, tool, input)});
   if (${mcp}) { await probe('host-init', {subtype:'mcp_message',server_name:'agentic_os',message:{jsonrpc:'2.0',id:6,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'stand-in',version:'1'}}}}); record({fixture:'host-tools', listed: await probe('host-list', {subtype:'mcp_message',server_name:'agentic_os',message:{jsonrpc:'2.0',id:7,method:'tools/list',params:{}}})}); }
   msg({type:'assistant',parent_tool_use_id:null,user_message_uuid:user,message:{id:randomUUID(),type:'message',role:'assistant',model:'fixture-model',content:[{type:'text',text:'Found it.'}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:1200,cache_creation_input_tokens:9000,cache_read_input_tokens:14000,output_tokens:4}}});
   finish();
` + source.slice(to);
  fs.writeFileSync(script, source);
  return script;
}

async function claudeTurn(mcp: boolean, config: Partial<ManagedConfig> = {}) {
  const root = fs.realpathSync.native(tmpDir('aos-on-demand-claude-'));
  const script = standIn(root, mcp);
  const profile = { home: root, userHome: root, tempDir: root, executableSha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') };
  const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, process.env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' }, profile);
  const events: Array<{ kind: string; text: string; detail?: any }> = [];
  let runtime: Record<string, any> | undefined, enforcement: string[] = [], limitations: string[] = [];
  const sink: RuntimeSink = { binding: (_id, p) => { runtime = p.runtime; enforcement = p.enforcement; limitations = p.limitations; }, acknowledged: () => undefined, event: (e) => { events.push(e as never); }, resolved: () => undefined, request: () => undefined };
  const s: RuntimeSpec = { osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'Find the mesh tool and use it.', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, ...(mcp ? { mcp: ['maya'], accessContract: 4 } : {}), ...config } as ManagedConfig, ...(mcp ? { mcpServers: { maya: { type: 'stdio', command: 'python.exe' } }, hostTools: HOST } : {}) };
  const handle = adapter.start(s, sink);
  cleanup.push(async () => { await handle.close().catch(() => undefined); await handle.exited; });
  const result = await handle.done;
  const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const argv: string[] = calls.find(c => c.fixture === 'argv').args;
  const probes = new Map<string, any[]>();
  for (const c of calls.filter(c => c.fixture === 'search-probe')) probes.set(c.tool, [...(probes.get(c.tool) ?? []), c]);
  return { result, argv, calls, probes, events, runtime, enforcement, limitations, spec: s };
}

describe('Claude: a turn with tool search through the real SDK transport (stand-in runtime, the app\'s own profile)', () => {
  it('names ToolSearch, keeps every check, and every tool usable: a search runs unasked, the tool it finds is decided by its own name, an ungranted one stays refused', async () => {
    const t = await claudeTurn(true);
    expect(t.result).toEqual({ state: 'finished', error: undefined });
    const tools = t.argv[t.argv.indexOf('--tools') + 1]!.split(',');
    expect(tools).toContain(CLAUDE_TOOL_SEARCH);
    expect(tools).toEqual(claudeTools(t.spec, true).allowed);
    expect(t.argv).toContain('--strict-mcp-config');
    expect(Object.keys(JSON.parse(t.argv[t.argv.indexOf('--mcp-config') + 1]!).mcpServers)).toEqual(expect.arrayContaining(['maya']));
    // the searches: allowed by the hook and never asked about
    const [select, word, malformed] = t.probes.get(CLAUDE_TOOL_SEARCH)!;
    expect(select.result.hookSpecificOutput).toMatchObject({ permissionDecision: 'allow', updatedInput: { query: 'select:mcp__maya__mesh_info' } });
    expect(word.result.hookSpecificOutput).toMatchObject({ permissionDecision: 'allow', updatedInput: { query: 'meshes', max_results: 10 } });
    expect(malformed.result.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/tool search schema/) });
    // the tool it finds: the same name, the hook's decision is the one the policy gives that name (this agent asks for it)
    const found = t.probes.get('mcp__maya__mesh_info')![0].result.hookSpecificOutput;
    expect(found.permissionDecision).toBe(claudePermissionDecision(t.spec, 'mcp__maya__mesh_info', {}));
    expect(found.permissionDecision).not.toBe('deny');
    // a server it was not given: refused as before, whatever the search could say
    expect(t.probes.get('mcp__3dsmax__render')![0].result.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/outside the session tool policy/) });
    // Agentic OS's own tool runs unasked, and its server keeps every tool in the prompt (alwaysLoad)
    expect(t.probes.get('mcp__agentic_os__request_network_access')![0].result.hookSpecificOutput.permissionDecision).toBe('allow');
    const listed = t.calls.find(c => c.fixture === 'host-tools').listed.mcp_response.result.tools as Array<{ name: string; _meta?: Record<string, unknown> }>;
    expect(listed.map(x => x.name)).toEqual(['request_network_access']);
    for (const x of listed) expect(x._meta?.['anthropic/alwaysLoad'], x.name).toBe(true);
    // the fixture's own refused probes (Bash, WebFetch, Agent, mcp__foreign__write, an escaping Write, a secret Read) all refused
    expect(t.calls.filter(c => c.fixture === 'policy-probe').map(c => c.result?.hookSpecificOutput?.permissionDecision)).toEqual(['deny', 'deny', 'deny', 'deny', 'deny', 'deny']);
    // what the runtime reported, recorded: the policy says tool search is on, its init list kept every tool
    expect(t.runtime?.toolSearch).toBe('on');
    expect(t.runtime?.tools).toEqual(expect.arrayContaining(['Read', 'Edit', 'Write', 'AskUserQuestion', CLAUDE_TOOL_SEARCH, 'mcp__maya__mesh_info', 'mcp__maya__scene_save']));
    expect(t.enforcement.join('\n')).toMatch(/Claude Code's tool search: its MCP servers' tool definitions stay out of the prompt until it searches for a tool/);
    // said plainly on its card until a real turn confirms it
    expect(t.limitations.join('\n')).toMatch(/confirmed against a stand-in only, not yet by a real turn/);
    const metadata = t.events.find(e => e.text === 'Claude native policy metadata')!;
    expect(metadata.detail).toMatchObject({ toolCount: 8, toolSearch: true });
    // what the prompt is made of before input, and the first model call's prompt, numbers only
    const before = t.events.find(e => e.text.startsWith('Claude\'s prompt before input'))!;
    expect(before.text).toBe('Claude\'s prompt before input: 13,200 tokens of 1,000,000; MCP tool definitions 300 tokens in it, 222,500 more left out until a tool is searched for.');
    expect(before.detail).toMatchObject({ toolSearch: true, mcpTools: { count: 3, deferred: 2, deferredTokens: 222_500 } });
    expect(JSON.stringify(before.detail)).not.toMatch(/maya|mesh_info|request_network_access/);
    const first = t.events.filter(e => e.text.startsWith('Claude\'s first model call this turn'));
    expect(first).toHaveLength(1);
    expect(first[0]!.detail).toEqual({ promptTokens: 24_200, inputTokens: 1200, cacheReadInputTokens: 14_000, cacheCreationInputTokens: 9000, toolSearch: true });
  }, 60_000);

  it('a turn with no MCP server is launched as before: no ToolSearch, and a search the runtime tried would be refused', async () => {
    const t = await claudeTurn(false);
    expect(t.result).toEqual({ state: 'finished', error: undefined });
    expect(t.argv[t.argv.indexOf('--tools') + 1]!.split(',')).not.toContain(CLAUDE_TOOL_SEARCH);
    expect(t.probes.get(CLAUDE_TOOL_SEARCH)![0].result.hookSpecificOutput).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/offered only to a turn that has MCP servers/) });
    expect(t.runtime?.toolSearch).toBeUndefined();
    expect(t.limitations.join('\n')).not.toMatch(/tool search/);
    expect(t.events.find(e => e.text === 'Claude native policy metadata')!.detail).toMatchObject({ toolSearch: false });
  }, 60_000);
});

describe('Lattice Aspect\'s context bridge keeps its two tools in the prompt of a runtime that defers MCP tools', () => {
  it('each tool says so itself (_meta anthropic/alwaysLoad), so nothing waits for the bridge at start', async () => {
    const root = fs.realpathSync.native(tmpDir('aos-on-demand-bridge-'));
    const text = 'Notes attached to this agent.', sessionId = randomUUID(), contextId = randomUUID();
    const manifest: ContextManifest = { version: 2, sessionId, id: contextId, cwd: root, createdAt: new Date().toISOString(), entries: [], instructionsHash: createHash('sha256').update('').digest('hex'), textHash: createHash('sha256').update(text).digest('hex'), submittedHash: '', text, characters: text.length, estimatedTokens: 8, runtimeLoaded: 'unknown' };
    const submittedHash = manifest.submittedHash = contextHash(manifest);
    const snapshot = path.join(root, 'context.json'); fs.writeFileSync(snapshot, JSON.stringify(manifest));
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, path.join(__dirname, '..', 'agents', 'managed', 'context-bridge.ts'), '--context-snapshot', snapshot, sessionId, contextId, submittedHash], env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' }, stderr: 'pipe' });
    const client = new Client({ name: 'on-demand-test', version: '1.0.0' });
    cleanup.push(() => client.close());
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map(x => x.name)).toEqual(['read_context', 'search_context']);
    for (const x of tools) expect(x._meta?.['anthropic/alwaysLoad'], x.name).toBe(true);
    // still answers as before
    expect((await client.callTool({ name: 'read_context', arguments: {} })).content).toEqual([{ type: 'text', text }]);
  }, 30_000);
});

describe('Codex: its own tool search is never turned off by a confined launch', () => {
  const off = (names: readonly string[]) => names.map(name => ({ name, enabled: false, stage: 'stable' }));
  const everyday = [...off(CODEX_CONFINED_OFF.filter(n => !['collab', 'codex_hooks'].includes(n))), ...[...TRIAL_ENABLED_FEATURES].map(name => ({ name, enabled: true, stage: 'stable' }))];
  it('the confined switches, the everyday profile\'s launch and its overrides leave tool_search and its MCP deferral alone; the isolated trial keeps its exact list', () => {
    expect(CODEX_TOOL_SEARCH).toEqual(['tool_search', 'tool_search_always_defer_mcp_tools']);
    for (const name of CODEX_TOOL_SEARCH) {
      expect(CODEX_CONFINED_OFF, name).not.toContain(name);
      expect(confinedFeatureSwitches([]), name).not.toHaveProperty(name);
      expect(confinedFeatureSwitches(['multi_agent', 'tool_call_mcp_elicitation']), name).not.toHaveProperty(name);
      expect(profileOverrides({ skills: [], plugins: [], mcp: [] }).features, name).not.toHaveProperty(name);
      expect(profileLaunchArgs({ skills: [], plugins: [], mcp: [] }).join(' '), name).not.toContain(`features.${name}=`);
    }
    // the trial runs one executable chosen by its hash, with its reviewed list: the deferral switch off there (removed and
    // inert on it, so MCP tools stay deferred), tool_search never named by it, as before
    expect(TRIAL_DISABLED_FEATURES).toContain('tool_search_always_defer_mcp_tools');
    expect(TRIAL_DISABLED_FEATURES).not.toContain('tool_search');
    expect((trialOverrides().features as Record<string, boolean>).tool_search_always_defer_mcp_tools).toBe(false);
    expect(TRIAL_INERT_FEATURES.has('tool_search_always_defer_mcp_tools')).toBe(true);
    // everything else the launch turned off is still off
    expect(confinedFeatureSwitches([])).toMatchObject({ multi_agent: false, apps: false, js_repl: false, hooks: false, memories: false, view_image: false });
    expect(profileLaunchArgs({ skills: [], plugins: [], mcp: [] })).toContain('features.multi_agent=false');
  });

  it('reported on, by a release that still honours the switch or one that marks it removed: neither refused nor named as unclassified', () => {
    for (const stage of ['underDevelopment', 'stable', 'removed']) {
      const list = [...everyday, { name: 'tool_search', enabled: true, stage }, { name: 'tool_search_always_defer_mcp_tools', enabled: true, stage }];
      const reading = codexFeatureRule(list, false, CODEX_CONFINED_OFF, [...TRIAL_ENABLED_FEATURES], []);
      expect(reading.unclassified, stage).toEqual([]);
      expect(reading.onDespiteLaunch, stage).toEqual([]);
      expect(codexFeatureNotes(reading), stage).toEqual([]);
    }
    for (const name of CODEX_TOOL_SEARCH) expect(CODEX_KNOWN_ON[name], name).toMatch(/Codex's own tool search/);
  });
});

describe('Local · Strata: its catalog applies when the model\'s window is not known too', () => {
  // the owner's servers as his refused turn named them: tools and Agentic OS's estimate of their definitions in tokens
  const OWNER = [['node_repl', 814], ['3dsmax', 59_979], ['openaiDeveloperDocs', 1_022], ['blender', 5_288], ['maya', 13_908], ['rea', 78_899], ['pixellab', 102_580]] as const;
  const plan = (sizes: ReadonlyArray<readonly [string, number]>, window: number | undefined) => {
    let offered: readonly string[] | undefined = ['not planned'], asked = 0;
    const x = { mcpOffer: (full: readonly string[] | undefined) => { offered = full; }, mcpDemote: () => false, mcpDefinitions: () => sizes.map(([server, tokens]) => ({ server, tokens })) };
    const budget = planStrataMcp(x, { window, perToken: 3, own: () => { asked++; return 3690 * 3; }, fits: () => { asked++; return true; } });
    return { budget, offered, asked };
  };
  it('with no window its ceiling is the budget, smallest server first, and nothing is fitted against (every server was offered in full before)', () => {
    expect(plan(OWNER, undefined)).toEqual({ budget: STRATA_MCP_BUDGET_CEILING, offered: ['node_repl', 'openaiDeveloperDocs', 'blender', 'maya'], asked: 0 });
    // the owner's node_repl and rea (measured at 67k tokens a first turn when every server went in full): rea waits in the catalog
    expect(plan([['node_repl', 814], ['rea', 78_899]], undefined)).toEqual({ budget: 32_768, offered: ['node_repl'], asked: 0 });
    // a known window plans as before: a fifth of what it leaves, within the floor and the ceiling
    expect(plan(OWNER, 262_144)).toMatchObject({ budget: 32_768, offered: ['node_repl', 'openaiDeveloperDocs', 'blender', 'maya'] });
    // no server with tools: nothing planned, nothing offered
    expect(plan([], undefined)).toEqual({ budget: undefined, offered: ['not planned'], asked: 0 });
  });
});

/**
 * Every runtime the app runs, Local by sub-runtime, read from the records keyed by every runtime and sub-runtime: one added
 * later fails here by name until it has a row saying how its agents find MCP tools on demand, and what of it Agentic OS holds.
 */
const RUNTIMES: Array<{ name: string; provider: Backend }> = [
  ...(Object.keys(RUNTIME_NAME) as Backend[]).filter((b) => b !== 'local' && b !== 'cursor').map((b) => ({ name: b, provider: b })),
  ...LOCAL_RUNTIMES.map((r) => ({ name: `local:${r}`, provider: 'local' as const })),
];
const ON_DEMAND: Record<string, { how: string; check(): void }> = {
  claude: {
    how: 'Claude Code\'s ToolSearch, which Lattice Aspect now names in the turn\'s --tools list wherever it hands MCP servers to defer',
    check: () => { expect(claudeTools(spec({ mcp: ['maya'] }), true).allowed).toContain(CLAUDE_TOOL_SEARCH); },
  },
  codex: {
    how: 'Codex\'s own tool_search, always on in 0.167.0 (both switches marked removed); a confined launch no longer sends either switch',
    check: () => { for (const name of CODEX_TOOL_SEARCH) expect(confinedFeatureSwitches([])).not.toHaveProperty(name); },
  },
  grok: {
    how: 'Grok\'s own search_tool and use_tool, its always-on catalog of MCP tools; Lattice Aspect hands it its tool bridge and the servers named for it (2026-11-20), and never denies the catalog while it does',
    check: () => {
      const args = grokArgs({ config: { model: 'grok-4.6', policy: 'workspace', trustRuntime: true } as ManagedConfig, toolBridge: { name: 'agentic_os_tools', command: 'node', args: [], env: {}, folder: WORK } }, 'C:\\home').join(' ');
      expect(args).not.toMatch(/MCPTool|search_tool|use_tool/);
      expect(takesToolBridge({ provider: 'grok', config: { model: 'grok-4.6', policy: 'workspace', trustRuntime: true } as ManagedConfig })).toBe(true);
    },
  },
  opencode: {
    how: 'OpenCode discovers the turn bridge through ACP. In the measured 17-tool run, discovered tools appeared in its system message. Lattice Aspect sets no native tool-search switch.',
    check: () => { expect(takesToolBridge({ provider: 'opencode', config: { model: 'fixture/model', policy: 'workspace', access: 'standard', network: 'on', trustRuntime: true } as ManagedConfig })).toBe(true); },
  },
  antigravity: {
    how: 'not established: agy takes MCP servers only from his own files and has a lazy-load switch only in its internal configuration (McpToolConfig.enable_lazy_load), which neither its settings file nor --settings takes; Lattice Aspect hands it only its tool bridge',
    check: () => { expect(takesToolBridge({ provider: 'antigravity', config: { model: 'gemini-fixture-high', policy: 'workspace', access: 'standard', trustRuntime: true } as ManagedConfig })).toBe(true); },
  },
  'local:strata': {
    how: 'Lattice Aspect\'s own catalog of MCP tools (mcp_list_tools, mcp_describe_tool, mcp_call_tool) for every server past its budget (2026-11-12), its ceiling the budget when the model\'s window is not known (2026-11-13)',
    check: () => {
      expect(STRATA_MCP_CATALOG_TOOLS).toEqual(['mcp_list_tools', 'mcp_describe_tool', 'mcp_call_tool']);
      // the owner's seven servers against a 262,144-token window: the three large ones wait in the catalog
      expect(strataMcpFull([['node_repl', 814], ['3dsmax', 59_979], ['openaiDeveloperDocs', 1_022], ['blender', 5_288], ['maya', 13_908], ['rea', 78_899], ['pixellab', 102_580]].map(([server, tokens]) => ({ server: server as string, tokens: tokens as number })), strataMcpBudget(225_686))).toEqual(['node_repl', 'openaiDeveloperDocs', 'blender', 'maya']);
    },
  },
  'local:hermes': {
    how: 'Hermes\'s own tool search (tools.tool_search, "auto" by default: every MCP tool, those handed through ACP included, behind tool_search, tool_describe and tool_call); Lattice Aspect hands it the servers and its tool bridge and sets nothing of it',
    check: () => { expect(takesToolBridge({ provider: 'local', config: { model: 'hermes:default', policy: 'workspace', localRuntime: 'hermes', trustRuntime: true } as ManagedConfig })).toBe(true); },
  },
};

describe('every runtime has a row: how its agents find MCP tools on demand', () => {
  it.each(RUNTIMES)('$name', ({ name }) => {
    const row = ON_DEMAND[name];
    expect(row, `${name} has no row in ON_DEMAND: say how its agents find MCP tools on demand`).toBeTruthy();
    expect(row!.how.length).toBeGreaterThan(20);
    row!.check();
  });
});
