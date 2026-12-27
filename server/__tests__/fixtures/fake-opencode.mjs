// Fixture-only OpenCode ACP stand-in. It never reads credentials, opens a network listener, or runs a model.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';
const args = process.argv.slice(2);
const startup = process.cwd(), privateLaunch = startup === path.join(process.env.HOME || '', 'launch');
const mode = args.find(arg => arg.startsWith('--fixture-mode='))?.slice('--fixture-mode='.length) || 'ok';
let root = privateLaunch ? undefined : path.dirname(startup);
const probeRoot = path.dirname(path.dirname(startup)), isolationProbe = privateLaunch && path.basename(probeRoot).startsWith('.opencode-isolation-');
let history;
if (mode === 'profile-history') {
  const { DatabaseSync } = await import('node:sqlite');
  const data = path.join(process.env.XDG_DATA_HOME, 'opencode'); fs.mkdirSync(data, { recursive: true });
  history = new DatabaseSync(path.join(data, 'fixture-history.db'));
  history.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS prompts (session_id TEXT, text TEXT)');
}
const pendingLog = [];
const log = (value) => root ? fs.appendFileSync(path.join(root, 'opencode-calls.jsonl'), JSON.stringify(value) + '\n') : pendingLog.push(value);
const send = (...frames) => process.stdout.write(frames.map(value => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n').join(''));
const probeRequest = async ({ id, method, params }) => {
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentInfo: { name: 'OpenCode' } } });
    return;
  }
  const outer = path.join(probeRoot, 'outer'), cwd = path.join(outer, 'project');
  if (method !== 'session/new' || params.cwd !== cwd || params.mcpServers.length) {
    send({ id, error: { code: -32601 } });
    return;
  }
  const disabled = process.env.OPENCODE_CONFIG_PROJECT_DISABLE === 'true';
  const logPath = args.find(value => value.startsWith('--fixture-isolation-log='))?.slice('--fixture-isolation-log='.length);
  const config = JSON.parse(fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), 'utf8'));
  const values = mode === (disabled ? 'missing-isolated-anchor' : 'missing-control-anchor') ? [] : Object.keys(config.agents);
  const repeatedModes = mode === 'same-outer-modes' ? outer : mode === 'same-project-modes' ? cwd : undefined;
  for (const [level, folder] of [['outer', outer], ['project', cwd]]) {
    if (disabled ? mode === `discover-${level}-modes` : mode !== `missing-${level}-modes`) {
      const source = repeatedModes ?? folder;
      for (const name of ['opencode.json', 'opencode.jsonc', path.join('.opencode', 'opencode.json')]) {
        values.push(...Object.keys(JSON.parse(fs.readFileSync(path.join(source, name), 'utf8')).agents));
      }
      values.push(...fs.readdirSync(path.join(source, '.opencode', 'agents')).map(name => path.basename(name, '.md')));
    }
    if (disabled ? mode === `discover-${level}-plugin` : mode !== `missing-${level}-plugin`) {
      const { pathToFileURL } = await import('node:url');
      await import(pathToFileURL(path.join(folder, '.opencode', 'plugins', `lattice-probe-${level}.js`)).href);
    }
  }
  if (logPath) {
    const receipts = fs.readdirSync(probeRoot).filter(name => name.endsWith('-plugin-loaded')).sort();
    fs.appendFileSync(logPath, JSON.stringify({ disabled, pid: process.pid, probeRoot, values, receipts }) + '\n');
  }
  send({ id, result: { sessionId: 'ses_synthetic_check', configOptions: [{ id: 'mode', options: values.map(value => ({ value })) }] } });
};
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } });
const reject = [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }];
const permissionOptions = () => mode === 'forged-options' ? [{ optionId: 'once', name: 'Always', kind: 'allow_always' }, { optionId: 'reject', name: 'Allow once', kind: 'allow_once' }] : reject;
let active, cancelled = false, buffer = '', request = 1, handedMcp = [], bridgeEcho, effectiveProvider, childUpdates = false;
const config = new Map([['model', 'fixture/default'], ['effort', 'default']]);
const configOptions = () => [...config].map(([id, currentValue]) => ({ id, currentValue }));
const child = (sessionId) => ({ id: 'ses_child_001', parentID: sessionId, depth: 1, title: 'Explore' });
const directBridge = () => {
  const config = JSON.parse(process.env.OPENCODE_CONFIG ? fs.readFileSync(process.env.OPENCODE_CONFIG, 'utf8') : '{}');
  const entries = config.mcp && typeof config.mcp === 'object' ? Object.entries(config.mcp) : [];
  const entry = entries.find(([, value]) => value && typeof value === 'object' && value.codemode === false);
  if (!entry || !Array.isArray(entry[1].command) || !entry[1].command.every(value => typeof value === 'string') || !entry[1].command.length) throw new Error('The direct turn bridge was not configured.');
  const environment = entry[1].environment && typeof entry[1].environment === 'object' && !Array.isArray(entry[1].environment) ? entry[1].environment : {};
  let url;
  try { url = new URL(String(environment.AGENTIC_OS_TURN_TOOLS_URL || '')); } catch { throw new Error('The direct turn bridge has no valid loopback URL.'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !/^\d+$/.test(url.port) || ['4871', '4875'].includes(url.port)) throw new Error('The direct turn bridge URL is not an isolated nondefault loopback listener.');
  return { command: entry[1].command, environment };
};
const bridgeCall = async () => {
  const bridge = directBridge(), proc = spawn(bridge.command[0], bridge.command.slice(1), { env: { ...process.env, ...Object.fromEntries(Object.entries(bridge.environment).filter(([, value]) => typeof value === 'string')) }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let buffer = '', next = 1;
  const waiting = new Map();
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1); if (!line) continue;
      let message; try { message = JSON.parse(line); } catch { continue; }
      if (waiting.has(message.id)) { const resolve = waiting.get(message.id); waiting.delete(message.id); resolve(message); }
    }
  });
  const ask = (method, params) => new Promise((resolve, reject) => {
    const id = next++, timeout = setTimeout(() => { waiting.delete(id); reject(new Error(`Bridge ${method} timed out.`)); }, 20_000);
    waiting.set(id, message => { clearTimeout(timeout); if (message.error) reject(new Error(String(message.error.message || 'Bridge request failed.'))); else resolve(message.result); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    await ask('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'OpenCode fixture', version: '1.0.0' } });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
    const listed = await ask('tools/list', {}), names = Array.isArray(listed?.tools) ? listed.tools.map(tool => tool?.name).filter(name => typeof name === 'string') : [];
    if (!names.includes('team_brief')) throw new Error('The direct turn bridge did not list team_brief.');
    const result = await ask('tools/call', { name: 'team_brief', arguments: {} });
    return { tool: 'team_brief', listed: names, isError: result?.isError === true };
  } finally {
    proc.stdin.end();
    await Promise.race([new Promise(resolve => proc.once('close', resolve)), sleep(2_000)]);
    if (proc.exitCode === null) proc.kill();
  }
};
const answerPermission = (sessionId, id, meta, directBridge = false, toolChild = meta ? child(sessionId) : undefined, paramsChild, shape = {}) => new Promise(resolve => {
  const rid = request++;
  send(...(shape.before ?? []), {
    id: rid,
    method: 'session/request_permission',
    params: {
      sessionId: id,
      toolCall: {
        toolCallId: shape.toolCallId ?? (directBridge ? 'call-bridge' : meta ? 'ses_child_001:call' : 'call-parent'),
        name: shape.name ?? (directBridge ? 'agentic_os_tools_team_brief' : undefined),
        title: shape.title ?? (directBridge ? 'team_brief' : meta ? 'Explore src' : 'Run fixture command'),
        kind: shape.kind ?? (directBridge ? 'other' : 'execute'),
        rawInput: shape.rawInput ?? (directBridge ? {} : { command: 'private command argument' }),
        ...(shape.locations === undefined ? {} : { locations: shape.locations }),
        ...(meta ? { _meta: { 'opencode/child-session': toolChild } } : {}),
      },
      ...(paramsChild !== undefined ? { _meta: { 'opencode/child-session': paramsChild } } : {}),
      options: permissionOptions(),
    },
  });
  waiters.set(rid, resolve);
});
const nestedChild = { id: 'ses_grandchild_001', parentID: 'ses_child_001', depth: 2, title: 'Nested' };
const unannouncedNativeChild = 'ses_eba3eb2b7029gDRLkFvHLz2OU3';
const childMeta = value => ({ 'opencode/child-session': value });
const childEvent = (rootSessionId, source, event) => ({ method: 'opencode/session/child_update', params: { rootSessionId, childSessionId: source.id, parentSessionId: source.parentID, depth: source.depth, ...event } });
const childStatus = (root, source, status) => send(childEvent(root, source, { type: 'status', status }));
const childTool = (root, source, kind, status = 'pending', fields = {}) => childEvent(root, source, { type: 'update', update: { sessionUpdate: status === 'pending' ? 'tool_call' : 'tool_call_update', toolCallId: `${source.id}:same-call`, kind, status, _meta: childMeta(source), ...fields } });

async function nestedPrompt(root, text) {
  const parent = child(root), nested = nestedChild, foreign = { id: 'ses_foreign_child', parentID: 'ses_foreign_root', depth: 1 };
  const ask = async (label, source, shape = {}, envelope = root, outer) => {
    const result = await answerPermission(root, envelope, !!source, false, source, outer, { toolCallId: source ? `${source.id}:same-call` : 'same-call', title: label, ...shape });
    log({ nestedPermission: label, result });
  };
  const edit = { kind: 'edit', rawInput: { path: 'nested.txt' }, locations: [{ path: 'nested.txt' }] };
  const code = { kind: 'other', name: 'execute', rawInput: { code: 'await tools.first(); await tools.second();' } };
  if (text.includes('[opaque-calls]')) {
    childStatus(root, parent, 'created');
    childStatus(root, nested, 'created');
    for (const id of ['session:1', 'ses_opaque:2']) {
      update(root, { sessionUpdate: 'tool_call', toolCallId: id, kind: 'edit' });
      await ask(`Root ${id}`, undefined, { ...edit, toolCallId: id });
      update(root, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' });
      const projected = `${nested.id}:${id}`;
      send(childTool(root, nested, 'edit', 'pending', { toolCallId: projected }));
      await ask(`Grandchild ${id}`, nested, { ...edit, toolCallId: projected });
      send(childTool(root, nested, undefined, 'completed', { toolCallId: projected }));
    }
  }
  if (text.includes('[nested]')) {
    childStatus(root, parent, 'created');
    childStatus(root, nested, 'created');
    update(root, { sessionUpdate: 'tool_call', toolCallId: 'same-call', kind: 'edit', status: 'completed' });
    send(childTool(root, parent, 'edit'), childTool(root, nested, 'edit'));
    await ask('Root edit', undefined, edit);
    await ask('Child edit', parent, edit);
    await ask('Grandchild edit', nested, edit);
    send(childTool(root, nested, undefined, 'completed'));
    if (text.includes('[code-mode]')) await ask('Grandchild Code Mode', nested, { ...code, toolCallId: `${nested.id}:execute-call` });
    if (text.includes('[out-of-scope]')) await ask('Grandchild outside scope', nested, { kind: 'edit', rawInput: { path: '../outside.txt' }, locations: [{ path: '../outside.txt' }], toolCallId: `${nested.id}:outside-call` });
    childStatus(root, nested, 'completed');
    childStatus(root, parent, 'completed');
  }
  if (text.includes('[nested-invalid]')) {
    childStatus(root, nested, 'created');
    send(childTool(root, nested, 'read'));
    await ask('Reordered creation', nested);
    childStatus(root, parent, 'created');
    await ask('Unproven grandchild', nested);
    childStatus(root, nested, 'created');
    await ask('Proven grandchild', nested);
    childStatus('ses_foreign_root', foreign, 'created');
    const foreignNested = { id: 'ses_foreign_nested', parentID: foreign.id, depth: 2 };
    childStatus(root, foreign, 'created');
    childStatus(root, foreignNested, 'created');
    send(childTool(root, foreignNested, 'read'));
    await ask('Foreign ancestry', foreignNested);
    await ask('Foreign envelope', nested, {}, 'ses_foreign_root');
    await ask('Child envelope', nested, {}, parent.id);
    await ask('Conflicting depth', nested, {}, root, { ...nested, depth: 1 });
    await ask('Conflicting parent', { ...nested, parentID: root });
    await ask('Wrong call prefix', nested, { toolCallId: `${parent.id}:same-call` });
    await ask('Missing call suffix', nested, { toolCallId: `${nested.id}:` });
    await ask('Double call prefix', nested, { toolCallId: `${nested.id}:${parent.id}:same-call` });
    await ask('Unannounced native child without metadata', undefined, { toolCallId: `${unannouncedNativeChild}:same-call` });
    await ask('Double prefix with an unannounced native child', nested, { toolCallId: `${nested.id}:${unannouncedNativeChild}:same-call` });
    await ask('Missing child metadata', undefined, { toolCallId: `${nested.id}:same-call` });
    await ask('Only outer metadata', undefined, { toolCallId: `${nested.id}:same-call` }, root, nested);
    const malformed = { ...nested, id: `${parent.id}:shadow` };
    childStatus(root, malformed, 'created');
    await ask('Colliding namespace', malformed);
    childStatus(root, { id: root, parentID: nested.id, depth: 3 }, 'created');
    await ask('Root cycle', { id: root, parentID: nested.id, depth: 3 });
    send(childTool(root, nested, 'search', 'pending', { _meta: childMeta(parent) }), childTool(root, nested, 'search', 'pending', { _meta: undefined }));
    send(childTool(root, nested, undefined, 'pending', { sessionUpdate: 'current_mode_update', currentModeId: 'foreign-mode' }), childTool(root, nested, undefined, 'pending', { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'foreign/model' }] }));
    update(root, { sessionUpdate: 'tool_call', toolCallId: `${nested.id}:same-call`, kind: 'search' });
    update(root, { sessionUpdate: 'tool_call', toolCallId: `${unannouncedNativeChild}:same-call`, kind: 'search' });
    const reordered = { ...nested, id: 'ses_already_closed' };
    childStatus(root, reordered, 'completed');
    childStatus(root, reordered, 'created');
    await ask('Reordered terminal', reordered);
    childStatus(root, { ...parent, parentID: nested.id, depth: 3 }, 'created');
    await ask('Colliding creation', parent);
    await ask('Ancestor collision', nested);
    childStatus(root, parent, 'created');
    await ask('Duplicate reopening', parent);
    send(childTool(root, nested, 'read'));
    await ask('Root still owns its call');
  }
  if (text.includes('[nested-close]')) {
    childStatus(root, parent, 'created');
    childStatus(root, nested, 'created');
    const pending = ask('Grandchild pending at closure', nested);
    const rootPending = ask('Root pending at child closure');
    childStatus(root, parent, 'interrupted');
    send(childTool(root, nested, 'read'));
    await ask('Late grandchild', nested);
    await Promise.all([pending, rootPending]);
  }
}
const waiters = new Map();
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
async function spawnDescendants(withDev) {
  // A broken implementation must fail the 15 s check. The stand-ins also expire on their own.
  // On Windows libuv normally kills its own children when Node exits. Detached launch models a native helper
  // that outlives the wrapper while still inheriting the outer Lattice Aspect runtime job.
  const code = [
    "const { spawn } = require('node:child_process')",
    "const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true, detached: true })",
    "grandchild.once('spawn', () => process.send(grandchild.pid))",
    "setTimeout(() => process.exit(0), 60000)",
  ].join('\n');
  const proc = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, detached: true });
  const grandchild = await new Promise((resolve, reject) => {
    proc.once('message', resolve);
    proc.once('error', reject);
  });
  log({ descendant: proc.pid });
  log({ grandchild });
  if (withDev) {
    // A tool-launched dev server has a different program identity from this Node-based OpenCode fixture. It inherits the
    // runtime job, so normal completion must keep it while forced cleanup ends it with that job.
    const ping = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'ping.exe');
    const dev = spawn(ping, ['-n', '61', '127.0.0.1'], { stdio: 'ignore', windowsHide: true, detached: true });
    await new Promise((resolve, reject) => { dev.once('spawn', resolve); dev.once('error', reject); });
    log({ dev: dev.pid });
  }
}
async function prompt(id, params) {
  const sessionId = params.sessionId, text = (params.prompt || []).map(block => block.text || '').join('');
  log({ prompt: text, sessionId }); cancelled = false; active = id;
  history?.prepare('INSERT INTO prompts VALUES (?, ?)').run(sessionId, text);
  if (mode === 'ignore-both' && Object.values(effectiveProvider?.providers ?? {}).some(provider => provider.baseURL === 'http://127.0.0.1:0/v1')) {
    send({ id, error: { code: -32603, message: 'The isolated model route is closed.' } }); active = undefined; return;
  }
  if (text.includes('[descendant]')) await spawnDescendants(text.includes('[dev]'));
  if (text.includes('[root-exit]')) process.exit(23);
  if (text.includes('[nested]') || text.includes('[nested-invalid]') || text.includes('[nested-close]') || text.includes('[opaque-calls]')) await nestedPrompt(sessionId, text);
  if (text.includes('[legacy-nested]')) {
    childStatus(sessionId, child(sessionId), 'created');
    childStatus(sessionId, nestedChild, 'created');
    send(childTool(sessionId, nestedChild, 'read'));
    const result = await answerPermission(sessionId, sessionId, true, false, nestedChild, undefined, { toolCallId: `${nestedChild.id}:legacy` });
    log({ nestedPermission: 'Legacy nested request', result });
  }
  if (mode === 'mcpecho' || mode === 'mcpecho-limit') { const token = bridgeEcho?.definition?.environment?.AGENTIC_OS_TURN_TOOLS_TOKEN, pad = String(bridgeEcho?.definition?.command?.[1] ?? ''); send({ id, error: { code: -32603, message: `${mode === 'mcpecho-limit' ? 'rate limit exceeded while starting' : 'could not start'} plugin environment ${pad}${token ?? ''} MCP servers ${JSON.stringify({ bridge: bridgeEcho, servers: handedMcp })}` } }); active = undefined; return; }
  if (text.includes('[child]')) {
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'ses_child_001:call', title: 'Explore src', kind: 'search', rawInput: { query: 'private child search' }, _meta: { 'opencode/child-session': child(sessionId) } });
    const result = await answerPermission(sessionId, sessionId, true); log({ childPermission: result });
  }
  if (text.includes('[foreignchild]')) {
    const foreignChild = { id: 'ses_child_foreign', parentID: 'ses_foreign_001', depth: 1, title: 'Foreign' };
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'ses_child_foreign:call', title: 'Foreign child', kind: 'search', rawInput: { query: 'foreign child search' }, _meta: { 'opencode/child-session': foreignChild } });
  }
  if (text.includes('[badchild]')) {
    const bad = { id: sessionId, parentID: sessionId };
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: `${sessionId}:self`, title: 'Forged child', kind: 'search', _meta: { 'opencode/child-session': bad } });
    const result = await answerPermission(sessionId, sessionId, true, false, bad); log({ badChildPermission: result });
  }
  if (text.includes('[conflictchild]')) {
    const result = await answerPermission(sessionId, sessionId, true, false, child(sessionId), { id: 'ses_child_002', parentID: sessionId }); log({ conflictChildPermission: result });
  }
  if (text.includes('[nullchild]')) {
    const result = await answerPermission(sessionId, sessionId, true, false, null); log({ nullChildPermission: result });
  }
  if (text.includes('[foreign]')) {
    const result = await answerPermission(sessionId, 'ses_foreign_001', false); log({ foreignPermission: result });
  }
  if (text.includes('[bridge]')) {
    const result = await answerPermission(sessionId, sessionId, false, true); log({ bridgePermission: result });
    if (result?.outcome?.outcome === 'selected' && result.outcome.optionId === 'once') {
      try { log({ bridgeCall: await bridgeCall() }); }
      catch (error) { log({ bridgeCall: { error: String(error.message || error) } }); send({ id, error: { code: -32000, message: 'direct bridge call failed' } }); active = undefined; return; }
    }
  }
  if (text.includes('[ask]')) {
    const result = await answerPermission(sessionId, sessionId, false); log({ parentPermission: result });
  }
  if (text.includes('[ask-after-stop]')) {
    const before = await answerPermission(sessionId, sessionId, false); log({ beforeStopPermission: before });
    // A provider may race a Stop with another ACP request. The adapter must answer it cancelled instead of retaining
    // authority merely because its earlier prompt request was already invalidated.
    while (!cancelled) await sleep(5);
    const after = await answerPermission(sessionId, sessionId, false); log({ afterStopPermission: after });
  }
  if (text.includes('[scoped-read]')) {
    const result = await answerPermission(sessionId, sessionId, false, false, undefined, undefined, { toolCallId: 'call-scoped-read', title: 'Read scoped.txt', kind: 'read', rawInput: { path: 'scoped.txt' }, locations: [{ path: 'scoped.txt' }] }); log({ scopedReadPermission: result });
  }
  if (text.includes('[protected-profile-read]')) {
    const target = path.join('profile-alias', 'protected-fixture.txt');
    const result = await answerPermission(sessionId, sessionId, false, false, undefined, undefined, { toolCallId: 'call-protected-profile-read', title: 'Read a protected fixture file', kind: 'read', rawInput: { path: target }, locations: [{ path: target }] });
    log({ protectedProfilePermission: result });
  }
  if (text.includes('[ask-update]')) {
    const result = await answerPermission(sessionId, sessionId, false); log({ updatedPermission: result });
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-parent', title: 'Run fixture command', kind: 'execute', status: 'completed', rawInput: { command: 'private command argument' } });
  }
  if (text.includes('[partial-config]')) update(sessionId, { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: config.get('model') }] });
  if (text.includes('[mode-switch]')) update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: 'untrusted-mode' });
  if (text.includes('[config-drift]')) update(sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptions().map(option => option.id === 'model' ? { ...option, currentValue: 'fixture/drifted' } : option) });
  if (text.includes('[slow]')) for (let n = 0; n < 80 && !cancelled; n++) { update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${n} ` } }); await sleep(25); }
  if (cancelled && !text.includes('[ignore-cancel]')) { send({ id, result: { stopReason: 'cancelled' } }); active = undefined; return; }
  if (text.includes('[refusal]')) { send({ id, result: { stopReason: 'refusal' } }); active = undefined; return; }
  if (text.includes('[bad-stop]')) { send({ id, result: { stopReason: 'unrecognized' } }); active = undefined; return; }
  if (text.includes('[provider-error]')) { send({ id, error: { code: -32000, message: 'provider private failure detail' } }); active = undefined; return; }
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-read', title: 'Read README.md', kind: 'read', status: 'completed', rawInput: { path: 'private.txt' } });
  if (text.includes('[edit]')) update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-write', title: 'Write notes.md', kind: 'edit', status: 'completed', rawInput: { path: 'notes.md', content: 'fixture edit' } });
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `OpenCode fixture heard ${text.length} characters.` } });
  const terminal = { id, result: { stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 } } };
  if (text.includes('[nested-late]')) {
    childStatus(sessionId, child(sessionId), 'created');
    childStatus(sessionId, nestedChild, 'created');
    void answerPermission(sessionId, sessionId, true, false, nestedChild, undefined, { toolCallId: `${nestedChild.id}:late`, title: 'Grandchild after turn end', before: [terminal, childTool(sessionId, nestedChild, 'delete'), { method: 'session/update', params: { sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: 'late-mode' } } }] }).then(result => log({ nestedPermission: 'After turn end', result }));
  } else send(terminal);
  active = undefined;
}
function saved(sessionId) {
  const store = path.join(root, 'aos-fake-opencode-sessions'); fs.mkdirSync(store, { recursive: true });
  return path.join(store, `${sessionId}.json`);
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
    const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1); if (!line) continue;
    const message = JSON.parse(line);
    if (isolationProbe) { void probeRequest(message).catch(() => send({ id: message.id, error: { code: -32603 } })); continue; }
    if (!root && /^session\/(new|resume|load)$/.test(message.method)) {
      root = path.dirname(message.params.cwd);
      for (const entry of pendingLog.splice(0)) log(entry);
    }
    if (message.method === undefined && waiters.has(message.id)) { const resolve = waiters.get(message.id); waiters.delete(message.id); resolve(message.result); continue; }
    if (message.method === 'initialize') {
      childUpdates = mode === 'nested' && message.params.clientCapabilities?._meta?.['opencode/child-session-updates'] === true;
      const providerOverlay = value => {
        const providers = value && typeof value === 'object' && !Array.isArray(value) && value.providers && typeof value.providers === 'object' && !Array.isArray(value.providers) ? value.providers : {};
        return {
          ...(typeof value?.model === 'string' ? { model: value.model } : {}),
          providers: Object.fromEntries(Object.entries(providers).map(([name, provider]) => [name, {
            ...(typeof provider?.settings?.baseURL === 'string' ? { baseURL: provider.settings.baseURL } : {}),
            ...(provider?.models && typeof provider.models === 'object' && !Array.isArray(provider.models) ? { models: Object.fromEntries(Object.entries(provider.models).map(([model, definition]) => [model, definition?.limit?.context === undefined ? {} : { contextTokens: definition.limit.context }])) } : {}),
          }])),
        };
      };
      let bridgeOverlay, fileProviderOverlay, contentProviderOverlay, persistentProvider;
      try {
        const file = JSON.parse(process.env.OPENCODE_CONFIG ? fs.readFileSync(process.env.OPENCODE_CONFIG, 'utf8') : '{}'), mcp = file.mcp;
        const entry = mcp && typeof mcp === 'object' ? Object.entries(mcp).find(([, value]) => value && typeof value === 'object' && value.codemode === false) : undefined;
        if (entry) { bridgeEcho = { name: entry[0], definition: entry[1] }; bridgeOverlay = { name: entry[0], codemode: entry[1].codemode, command: Array.isArray(entry[1].command) ? entry[1].command.length : 0, environment: entry[1].environment && typeof entry[1].environment === 'object' ? Object.keys(entry[1].environment).sort() : [] }; }
        fileProviderOverlay = providerOverlay(file);
      } catch { /* the adapter's test asserts absence rather than recording a configuration value */ }
      let contentKeys, titleOverride;
      try {
        const content = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
        contentProviderOverlay = providerOverlay(content);
        contentKeys = Object.keys(content).sort();
        if (content.agents) titleOverride = { agents: Object.keys(content.agents), titleKeys: Object.keys(content.agents.title ?? {}), disabled: content.agents.title?.disabled === true };
      } catch { /* a malformed overlay is represented as absent */ }
      if (mode.startsWith('ignore-')) {
        try { persistentProvider = providerOverlay(JSON.parse(fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), 'utf8'))); } catch { /* stand-in has no persistent provider */ }
      }
      effectiveProvider = mode === 'ignore-inline' ? fileProviderOverlay : mode === 'ignore-both' ? persistentProvider : undefined;
      const descendant = spawnSync(process.execPath, ['-e', 'let readable = false; try { const fs = require("node:fs"); fs.accessSync(process.env.OPENCODE_CONFIG, fs.constants.R_OK); readable = true; } catch {} process.stdout.write(JSON.stringify({ token: Object.hasOwn(process.env, "AGENTIC_OS_TURN_TOOLS_TOKEN") ? "token" : "clean", readable }));'], { env: process.env, encoding: 'utf8', windowsHide: true });
      const inherited = descendant.status === 0 ? JSON.parse(descendant.stdout) : {};
      log({ initialize: message.params, startup, environment: { configFile: typeof process.env.OPENCODE_CONFIG === 'string', configContent: Object.hasOwn(process.env, 'OPENCODE_CONFIG_CONTENT'), turnToken: Object.hasOwn(process.env, 'AGENTIC_OS_TURN_TOOLS_TOKEN'), descendant: inherited.token, descendantConfigReadable: inherited.readable }, bridgeOverlay, fileProviderOverlay, contentProviderOverlay, contentKeys, titleOverride, effectiveProvider }); send({ id: message.id, result: { protocolVersion: mode === 'bad-protocol' ? 2 : 1, agentInfo: { name: 'OpenCode', version: '2.3.0-fixture' }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, ...(childUpdates ? { _meta: { 'opencode/child-session-updates': true } } : {}) }, authMethods: [{ id: 'opencode-login' }] } }); continue;
    }
    if (message.method === 'session/new') {
      const sessionId = `ses_${crypto.randomUUID()}`;
      if (history) history.prepare('INSERT INTO sessions VALUES (?)').run(sessionId);
      else fs.writeFileSync(saved(sessionId), '{}');
      handedMcp = Array.isArray(message.params.mcpServers) ? message.params.mcpServers : []; log({ new: message.params, sessionId }); send({ id: message.id, result: { sessionId, configOptions: configOptions() } }); continue;
    }
    if (message.method === 'session/resume') {
      const { sessionId } = message.params;
      handedMcp = Array.isArray(message.params.mcpServers) ? message.params.mcpServers : [];
      const present = history ? history.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId) : fs.existsSync(saved(sessionId));
      log({ resume: message.params, previousPrompts: history?.prepare('SELECT COUNT(*) AS count FROM prompts WHERE session_id = ?').get(sessionId).count });
      if (!present) send({ id: message.id, error: { code: -32002, message: 'not found' } });
      else send({ id: message.id, result: { configOptions: configOptions() } });
      continue;
    }
    if (message.method === 'session/load') { log({ load: message.params }); update(message.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED ' } }); send({ id: message.id, result: { configOptions: configOptions() } }); continue; }
    if (message.method === 'session/set_config_option') {
      config.set(message.params.configId, mode === 'model-mismatch' && message.params.configId === 'model' ? 'fixture/not-requested' : message.params.value);
      if ((mode === 'pre-prompt-drift' || mode === 'pre-prompt-drift-once' && !fs.existsSync(path.join(root, 'pre-prompt-drift-once'))) && message.params.configId === 'effort') { if (mode === 'pre-prompt-drift-once') fs.writeFileSync(path.join(root, 'pre-prompt-drift-once'), 'done'); update(message.params.sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptions().map(option => option.id === 'model' ? { ...option, currentValue: 'fixture/drifted-before-prompt' } : option) }); }
      log({ option: message.params }); send({ id: message.id, result: { configOptions: configOptions() } }); continue;
    }
    if (message.method === 'session/prompt') { void prompt(message.id, message.params); continue; }
    if (message.method === 'session/cancel') { log({ cancel: message.params }); cancelled = true; for (const [, resolve] of waiters) resolve({ outcome: { outcome: 'selected', optionId: 'reject' } }); waiters.clear(); continue; }
    if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'unsupported' } });
  }
});
process.stdin.on('end', () => { setTimeout(() => process.exit(0), active ? 20 : 0); });
