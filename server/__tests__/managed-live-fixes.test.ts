import { vi } from 'vitest';
import type * as ChildProcesses from 'node:child_process';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: async (pid: number) => ({ state: 'same', identity: { pid, executable: process.execPath, createdAt: '133700000000000000', observedAt: new Date().toISOString(), observed: 'same' } }) }));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof ChildProcesses>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => { if (args[0] !== process.execPath) throw Error('Only fixture Node children allowed'); const child = actual.spawn(...args); child.kill = () => { throw Error('Termination forbidden'); }; return child; } };
});
import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { testApp, waitFor, tmpDir } from './helpers.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { ClaudeManagedAdapter } from '../agents/managed/claude.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { RpcRequestRefused } from '../agents/managed/json-rpc.js';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { contextHash } from '../agents/managed/context-hash.js';
import type { ContextManifest } from '../../shared/unified.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

// Codex 0.160.0 keeps no rollout until a thread's first turn: reading or resuming a thread that never received
// input answers -32600 "thread not loaded" / "no rollout found" (live trial probe, 2026-10-10).
function codexFixture() {
  const h = testApp(), root = path.join(h.root, 'runtime'); fs.mkdirSync(root);
  const script = runtimeFixture(root, 'codex', 'first-use');
  const original = fs.readFileSync(script, 'utf8');
  const readBranch = "else if(m.method === 'thread/read')";
  const emptyThread = `else if((m.method==='thread/read'||m.method==='thread/resume')&&fs.existsSync(path.join(root,'empty-'+m.params.threadId))) send({id:m.id,error:{code:-32600,message:(m.method==='thread/read'?'thread not loaded: ':'no rollout found for thread id ')+m.params.threadId}});\n  `;
  const appsBranch = "else if(m.method === 'app/installed')";
  const refuseApps = `else if(m.method === 'app/installed' && fs.existsSync(path.join(root,'refuse-apps'))) rpc(m.id,{apps:[{id:'fixture-app',callable:true}]});\n  `;
  fs.writeFileSync(script, original.replace(readBranch, emptyThread + readBranch).replace(appsBranch, refuseApps + appsBranch).replace("note('future/notification',{threadId:native});", "if(mode==='first-use'){finish();return;}note('future/notification',{threadId:native});"));
  const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, CODEX_HOME: root, AOS_FIXTURE_ROOT: root };
  const adapter = new CodexManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, env, { account: 'chatgpt', modelProvider: 'openai' });
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, checkWriter: async () => undefined, adapters: { codex: adapter } };
  let managed = new ManagedSessions(deps);
  const session = managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } });
  const calls = () => fs.existsSync(path.join(root, 'calls.jsonl')) ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const idle = () => waitFor(() => !(managed as any).handles.size && !(managed as any).finalizations.size && !(managed as any).starting.size);
  cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
  return { root, session, calls, idle, get managed() { return managed; }, send: () => managed.send(session.id, { idempotencyKey: randomUUID(), text: 'Synthetic live-fix turn' }), reboot: async () => { await managed.shutdown(); managed.detachForQuit(false); managed = new ManagedSessions({ ...deps, operations: new OrchestrationStore(h.config.dataDir) }); } };
}

it('classifies only the no-saved-thread refusal, and keeps the runtime\'s words on one bounded line without token-like values', () => {
  expect(new RpcRequestRefused('thread/read', -32600, 'thread not loaded: 01a1').reason).toBe('no-saved-thread');
  expect(new RpcRequestRefused('thread/resume', -32600, 'no rollout found for thread id 01a1').reason).toBe('no-saved-thread');
  expect(new RpcRequestRefused('thread/read', -32603, 'thread not loaded: 01a1').reason).toBeUndefined();
  expect(new RpcRequestRefused('thread/read', -32600, 'permission denied').reason).toBeUndefined();
  // 2026-11-07 (docs/DECISIONS.md "A refusal keeps the runtime's words"): the open floor check's restricted Codex agent
  // failed three turns with "(-32603)." and nothing else; the message Codex sent named the failing sandbox helper.
  const hidden = new RpcRequestRefused('thread/start', -32603, 'error creating thread: failed to load AGENTS.md instructions for environment `local`: fs sandbox helper failed with status exit code: 0xc0000142: ');
  expect(hidden.message).toBe('Provider explicitly rejected thread/start (-32603): error creating thread: failed to load AGENTS.md instructions for environment `local`: fs sandbox helper failed with status exit code: 0xc0000142:');
  expect(new RpcRequestRefused('thread/start', -32603).message).toBe('Provider explicitly rejected thread/start (-32603).');
  // Configuration errors can quote the configuration: key-like values and long identifiers never reach the record.
  const quoted = new RpcRequestRefused('thread/start', -32600, 'failed to load configuration: mcp_servers.x.env.API_KEY = sk-live-0123456789abcdefghij\nline two\twith a token=abc.def');
  expect(quoted.message).toBe('Provider explicitly rejected thread/start (-32600): failed to load configuration: mcp_servers.x.env.API_KEY = [removed] line two with a token=[removed]');
  expect(new RpcRequestRefused('thread/read', -32600, `thread not loaded: ${'a'.repeat(32)}`).message).not.toContain('aaaa');
  expect(new RpcRequestRefused('thread/read', -32600, 'x'.repeat(1000)).message.length).toBeLessThan(300);
});

it('replaces an empty Codex thread left by a refused first turn, across a restart', async () => {
  const h = codexFixture();
  fs.writeFileSync(path.join(h.root, 'refuse-apps'), 'synthetic');
  await h.send(); await h.idle();
  const empty = h.managed.get(h.session.id).binding.nativeId;
  expect(empty).toBeTruthy(); expect(h.calls().some(c => c.method === 'turn/start')).toBe(false);
  fs.unlinkSync(path.join(h.root, 'refuse-apps')); fs.writeFileSync(path.join(h.root, `empty-${empty}`), 'synthetic');
  await h.reboot(); await h.send(); await h.idle();
  const replacement = h.managed.get(h.session.id).binding.nativeId;
  expect(replacement).toBeTruthy(); expect(replacement).not.toBe(empty);
  expect(h.managed.get(h.session.id).binding.abandonedNativeIds).toEqual([empty]);
  expect(h.managed.get(h.session.id).execution).toBe('finished');
  expect(h.calls().filter(c => c.method === 'thread/start')).toHaveLength(2);
  expect(h.calls().filter(c => c.method === 'turn/start').map(c => c.params.threadId)).toEqual([replacement]);
  expect(h.managed.snapshot(h.session.id).events.some(e => e.kind === 'diagnostic' && e.text.includes(`no history for the earlier native thread ${empty}`))).toBe(true);
  // The replacement has history, so the next turn resumes it exactly.
  await h.send(); await h.idle();
  expect(h.managed.get(h.session.id).binding.nativeId).toBe(replacement);
  expect(h.calls().filter(c => c.method === 'thread/resume').map(c => c.params.threadId)).toEqual([replacement]);
}, 30000);

it('never replaces a Codex thread after a send was acknowledged on it', async () => {
  const h = codexFixture();
  await h.send(); await h.idle();
  const native = h.managed.get(h.session.id).binding.nativeId!;
  expect(h.managed.get(h.session.id).execution).toBe('finished');
  fs.writeFileSync(path.join(h.root, `empty-${native}`), 'synthetic');
  await h.send(); await h.idle();
  expect(h.managed.get(h.session.id).binding.nativeId).toBe(native);
  expect(h.managed.get(h.session.id).execution).toBe('failed');
  expect(h.calls().filter(c => c.method === 'thread/start')).toHaveLength(1);
  expect(h.calls().filter(c => c.method === 'turn/start')).toHaveLength(1);
}, 30000);

it('never replaces a Codex thread whose acknowledged sends were archived out of memory (review M1)', async () => {
  const h = codexFixture();
  await h.send(); await h.idle();
  const native = h.managed.get(h.session.id).binding.nativeId!;
  expect(h.managed.get(h.session.id).nativeTurnId).toBeTruthy();
  // Archival moves old acknowledged actions out of the hot list; the durable acknowledgement marker remains.
  const state = (h.managed as unknown as { state: { actions: Array<{ sessionId: string }> } }).state;
  state.actions = state.actions.filter(a => a.sessionId !== h.session.id);
  fs.writeFileSync(path.join(h.root, `empty-${native}`), 'synthetic');
  await h.send(); await h.idle();
  expect(h.managed.get(h.session.id).binding.nativeId).toBe(native);
  expect(h.managed.get(h.session.id).binding.abandonedNativeIds).toBeUndefined();
  expect(h.calls().filter(c => c.method === 'thread/start')).toHaveLength(1);
}, 30000);

it.each(['builtin', 'third-party', 'duplicate', 'renamed-external'] as const)('Claude pilot init accepts only the pinned CLI built-in plugins: %s', async mode => {
  const root = tmpDir('pilot-plugins-'), script = runtimeFixture(root, 'claude');
  let source = fs.readFileSync(script, 'utf8').replace('const root = process.env.AOS_FIXTURE_ROOT;', `const root = ${JSON.stringify(root)};`);
  source = source.replace("else if(subtype==='get_context_usage')", "else if(subtype==='get_hooks_listing') control(m.request_id,{hooks:[],policy:{disabledByPolicy:false,managedOnly:false,pluginOnly:false,allDisabled:false,policyHookCount:0},safeMode:{managedHooksStillApply:false}});\n   else if(subtype==='get_context_usage')");
  source = source.replace("systemTools:mode===", "memoryFiles:[],systemTools:mode===");
  source = source.replace("tools:['Read','Write','AskUserQuestion']", "tools:['Read','Write','Edit','AskUserQuestion']");
  const builtin = (name: string) => `{name:'${name}',path:'builtin',source:'${name}@builtin'}`;
  const plugins = mode === 'builtin' ? `[${builtin('cc-plugin-agents-md')},${builtin('cc-plugin-telemetry')}]`
    : mode === 'duplicate' ? `[${builtin('cc-plugin-telemetry')},${builtin('cc-plugin-telemetry')}]`
    : mode === 'renamed-external' ? "[{name:'cc-plugin-telemetry',path:'C:/Users/x/.claude/plugins/telemetry',source:'cc-plugin-telemetry@some-marketplace'}]"
    : `[${builtin('cc-plugin-telemetry')},{name:'someone-elses-plugin',path:'C:/plugins/x',source:'someone-elses-plugin@market'}]`;
  source = source.replace("skills:[],plugins:[],output_style", `skills:[],plugins:${plugins},output_style`);
  const initAt = source.indexOf("   msg({type:'system',subtype:'init'"), hookAt = source.indexOf('   const callback=hooks?.PreToolUse', initAt), endAt = source.indexOf("  } else if(m.type==='control_response'", hookAt);
  source = source.slice(0, hookAt) + '   finish();\n' + source.slice(endAt);
  expect(initAt).toBeGreaterThan(0);
  fs.writeFileSync(script, source);
  const profile = { home: root, userHome: root, tempDir: root, executableSha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') };
  const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, process.env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' }, profile);
  let binding = 0; const events: any[] = [];
  const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'Synthetic', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, { binding() { binding++; }, event(e) { events.push(e); }, resolved() {}, acknowledged() {}, request() {} });
  try {
    const result = await handle.done;
    if (mode === 'builtin') { expect(result.state).toBe('finished'); expect(binding).toBe(1); }
    else { expect(result.state).not.toBe('finished'); expect(binding).toBe(0); expect(events.some(e => e.kind === 'diagnostic' && /unexpected customization/.test(e.text))).toBe(true); }
  } finally { await handle.close(); await handle.exited; }
  const metadata = events.find(e => e.text === 'Claude native policy metadata');
  expect(metadata.detail.plugins.map((p: any) => p.name)).toContain('cc-plugin-telemetry');
}, 15000);

// 2026-11-12, live (the owner's first real Claude turn since the vault pack): every agent is given the vault's notes as
// attached context (contextPack), so every Claude turn on the account route carried the context bridge, and the route
// still refused it: "The isolated Claude pilot does not enable context MCP helpers." The bridge is one more --mcp-config
// server, so the turn runs as one with a named server does: without safe mode, which drops every such server.
it.each(['still connecting', 'already connected'] as const)('a Claude turn on the account route takes attached context, its bridge %s: the bridge is handed, and safe mode is not passed', async timing => {
  const root = tmpDir('pilot-context-'), script = runtimeFixture(root, 'claude');
  let source = fs.readFileSync(script, 'utf8').replace('const root = process.env.AOS_FIXTURE_ROOT;', `const root = ${JSON.stringify(root)};`);
  // no safeMode evidence in the hooks listing: a turn without safe mode must not be asked for it
  source = source.replace("else if(subtype==='get_context_usage')", "else if(subtype==='get_hooks_listing') control(m.request_id,{hooks:[],policy:{disabledByPolicy:false,managedOnly:false,pluginOnly:false,allDisabled:false,policyHookCount:0}});\n   else if(subtype==='get_context_usage')");
  source = source.replace("systemTools:mode===", "memoryFiles:[],systemTools:mode===");
  source = source.replace("tools:['Read','Write','AskUserQuestion']", "tools:['Read','Write','Edit','AskUserQuestion']");
  // as real Claude Code did (2026-11-12): the bridge is still connecting at the first status reads (the owner's second failure, 'MCP
  // scope is not ready'); or it is connected at once, and then its two tools are in the context usage the account route checks
  const slow = "{name:'agentic_context',status:mcpStatusCalls<3?'pending':'connected',tools:mcpStatusCalls<3?[]:[{name:'read_context'},{name:'search_context'}]}";
  expect(source).toContain("{name:'agentic_context',status:'connected',tools:[{name:'read_context'},{name:'search_context'}]}");
  if (timing === 'still connecting') source = source.replace("{name:'agentic_context',status:'connected',tools:[{name:'read_context'},{name:'search_context'}]}", slow);
  expect(source).toContain('skills:{includedSkills:0},mcpTools:[]');
  if (timing === 'already connected') source = source.replace('skills:{includedSkills:0},mcpTools:[]', "skills:{includedSkills:0},mcpTools:[{name:'mcp__agentic_context__read_context',tokens:0},{name:'mcp__agentic_context__search_context',tokens:0}]");
  const initAt = source.indexOf("   msg({type:'system',subtype:'init'"), hookAt = source.indexOf('   const callback=hooks?.PreToolUse', initAt), endAt = source.indexOf("  } else if(m.type==='control_response'", hookAt);
  source = source.slice(0, hookAt) + '   finish();\n' + source.slice(endAt);
  expect(initAt).toBeGreaterThan(0);
  fs.writeFileSync(script, source);
  const text = 'Notes attached to this agent.', sessionId = randomUUID(), contextId = randomUUID();
  const manifest: ContextManifest = { version: 2, sessionId, id: contextId, cwd: root, createdAt: new Date().toISOString(), entries: [], instructionsHash: createHash('sha256').update('').digest('hex'), textHash: createHash('sha256').update(text).digest('hex'), submittedHash: '', text, characters: text.length, estimatedTokens: 8, runtimeLoaded: 'unknown' };
  const submittedHash = manifest.submittedHash = contextHash(manifest);
  const snapshot = path.join(root, 'context.json'); fs.writeFileSync(snapshot, JSON.stringify(manifest));
  const contextServer = { command: process.execPath, args: ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, path.resolve('server/agents/managed/context-bridge.ts'), '--context-snapshot', snapshot, sessionId, contextId, submittedHash] };
  const profile = { home: root, userHome: root, tempDir: root, executableSha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') };
  const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, process.env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' }, profile);
  let binding = 0;
  const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'Reply with the word ready', contextServer, config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, { binding() { binding++; }, event() {}, resolved() {}, acknowledged() {}, request() {} });
  try {
    const result = await handle.done;
    expect(result).toEqual({ state: 'finished', error: undefined }); expect(binding).toBe(1);
  } finally { await handle.close(); await handle.exited; }
  const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  if (timing === 'still connecting') expect(calls.filter(c => c.request?.subtype === 'mcp_status').length).toBeGreaterThanOrEqual(3); // it waited for the bridge
  const turns = calls.filter(c => c.fixture === 'argv').map(c => c.args as string[]).filter(args => args.includes('--mcp-config'));
  expect(turns.length).toBeGreaterThan(0);
  for (const args of turns) {
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]!).mcpServers.agentic_context).toBeTruthy();
    expect(args).toContain('--restricted'); expect(args).not.toContain('--safe-mode');
    expect(args.join(' ')).not.toContain('mcp__*');
  }
}, 30000);
