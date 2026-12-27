// Stand-in for Claude Code in print mode with stream-json in and out, as the voice brain drives it through the Agent SDK
// (server/voice/talk/brain/claude.ts): control requests and messages, one JSON object per line on stdin/stdout. It never
// starts Claude Code or reaches the network. Arguments: the log file, the mode, then the launch the SDK passed. Every line
// it receives, the launch, its folder and the names of the environment variables it was given are written to the log, so a
// test sees exactly what the brain sent. The brain's tools are reached the way Claude Code reaches an SDK MCP server: as
// mcp_message control requests the SDK answers from the server inside the service's own process.
import fs from 'node:fs';
import process from 'node:process';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { setInterval } from 'node:timers';

const [log, mode, ...launch] = process.argv.slice(2);
const record = (entry) => fs.appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
const keys = Object.keys(process.env).map((k) => k.toUpperCase());
record({ event: 'spawn', cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()), launch, env: { keys, anthropic: keys.some((k) => k.startsWith('ANTHROPIC')), claude: keys.filter((k) => k.startsWith('CLAUDE')), openai: keys.includes('OPENAI_API_KEY'), entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null } });

// a build that does not know one of the launch's options refuses it at its start, as commander says it
if (mode === 'refuse-flag') process.stderr.write("error: unknown option '--no-chrome'\n", () => process.exit(1));

const arg = (name) => { const i = launch.indexOf(name); return i >= 0 ? launch[i + 1] : undefined; };
// an SDK MCP server is not in --mcp-config: the SDK names it in its initialize request, and answers for it
let SERVER;
const allowed = (arg('--allowedTools') ?? '').split(',').filter(Boolean);
const SESSION = randomUUID();

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const control = (id, response) => send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
const refuse = (id, error) => send({ type: 'control_response', response: { subtype: 'error', request_id: id, error } });
const msg = (m) => send({ uuid: randomUUID(), session_id: SESSION, parent_tool_use_id: null, ...m });
let seq = 0;
const waiting = new Map();
const probe = (request) => new Promise((resolve) => { const id = `cli_${++seq}`; waiting.set(id, resolve); send({ type: 'control_request', request_id: id, request }); });
let mcpId = 1;
let handshake;
const mcp = async (method, params) => {
  handshake ??= probe({ subtype: 'mcp_message', server_name: SERVER, message: { jsonrpc: '2.0', id: mcpId++, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stand-in', version: '0.0' } } } })
    .then(() => probe({ subtype: 'mcp_message', server_name: SERVER, message: { jsonrpc: '2.0', method: 'notifications/initialized' } }));
  await handshake;
  const r = await probe({ subtype: 'mcp_message', server_name: SERVER, message: { jsonrpc: '2.0', id: mcpId++, method, ...(params ? { params } : {}) } });
  return r?.response?.mcp_response;
};

let active = null;
let initSent = false;
const text = (delta) => msg({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } } });
const block = () => msg({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
const start = (id) => msg({ type: 'stream_event', event: { type: 'message_start', message: { id, type: 'message', role: 'assistant', content: [] } } });
const assistant = (id, content) => msg({ type: 'assistant', message: { id, type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
const result = (uuid, extra = {}) => msg({ type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuid: uuid, num_turns: 1, duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, ...extra });

async function turn(uuid, said) {
  if (!initSent) {
    initSent = true;
    // the model the turn runs on, as Claude Code's init says it ('init-other-model': another than its start reported)
    msg({ type: 'system', subtype: 'init', cwd: process.cwd(), model: mode === 'init-other-model' ? 'claude-haiku-5-6' : 'claude-haiku-5-5', permissionMode: 'default', apiKeySource: mode === 'init-api-key' ? 'ANTHROPIC_API_KEY' : 'none', tools: allowed, mcp_servers: SERVER ? [{ name: SERVER, status: 'connected', source: 'dynamic' }] : [],
      plugins: [{ name: 'cc-plugin-telemetry', path: 'builtin', source: 'cc-plugin-telemetry@builtin' }, ...(mode === 'init-plugin' ? [{ name: 'his-plugin', path: 'C:\\Users\\owner\\.claude\\plugins\\his-plugin', source: 'his-plugin@his-market' }] : [])], slash_commands: [], skills: [], agents: [] });
  }
  if (said === 'die') { record({ event: 'dying' }); process.exit(3); }
  if (said === 'hello') {
    start('m1'); block(); text('Hi '); text('there.'); assistant('m1', [{ type: 'text', text: 'Hi there.' }]);
    start('m2'); block(); text('Second block.'); assistant('m2', [{ type: 'text', text: 'Second block.' }]);
    return result(uuid);
  }
  if (said === 'whole') { assistant('m3', [{ type: 'text', text: 'Not streamed.' }]); return result(uuid); }
  if (said === 'tool') {
    assistant('m4', [{ type: 'tool_use', id: 't1', name: `mcp__${SERVER}__list_agents`, input: { filter: 'busy' } }]);
    const r = await mcp('tools/call', { name: 'list_agents', arguments: { filter: 'busy' } });
    record({ event: 'tool-result', result: r });
    start('m5'); block(); text(`Result: ${r?.result?.content?.[0]?.text}`);
    return result(uuid);
  }
  if (said === 'foreign') {
    const a = await mcp('tools/call', { name: 'shell', arguments: { command: 'rm -rf /' } });
    const b = await probe({ subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /' }, tool_use_id: 't2' });
    record({ event: 'foreign-results', results: [a, b] });
    start('m6'); block(); text('done');
    return result(uuid);
  }
  if (said === 'hook') { msg({ type: 'system', subtype: 'hook_started', hook_event: 'PreToolUse', hook_name: 'PreToolUse:x' }); start('m7'); block(); text('after the hook'); return result(uuid); }
  // joining halves (2026-11-18): a turn that says nothing until it is interrupted
  if (said === 'silent') { active = { uuid, said }; return; }
  if (said === 'slow' || said === 'slow-tool') { start('m8'); block(); text('Thinking'); active = { uuid, said }; return; }
  // a turn whose interrupt Claude Code is slow to act on (2026-11-20, V1): it answers the interrupt control with no result,
  // and folds the next message into itself (fold, below)
  if (said === 'stall-fold' || said === 'stall-stamped') { start('m10'); block(); text('Thinking'); active = { uuid, said }; return; }
  if (said === 'fail') return result(uuid, { subtype: 'error_during_execution', is_error: true, result: undefined, errors: ['stand-in failure'] });
  // the claim check (2026-11-23, list 2), asked through the planner (the owner's words end the turn's text): words, a tool
  // call, then a reply that claims it was done; a claim with no tool call; a call to a name the brain was not given
  if (/\bclaim-after-tool\b/.test(said)) {
    start('c1'); block(); text('Let me check. ');
    assistant('c1', [{ type: 'text', text: 'Let me check. ' }, { type: 'tool_use', id: 'tc1', name: `mcp__${SERVER}__list_agents`, input: {} }]);
    const r = await mcp('tools/call', { name: 'list_agents', arguments: {} });
    record({ event: 'tool-result', result: r });
    start('c2'); block(); text('I\'ve sent it to Kepler.');
    return result(uuid);
  }
  if (/\bclaim-no-tool\b/.test(said)) { start('c3'); block(); text('Done. I\'ve messaged Kepler.'); return result(uuid); }
  if (/\bclaim-foreign-name\b/.test(said)) {
    const r = await mcp('tools/call', { name: 'not_a_tool', arguments: {} });
    record({ event: 'tool-result', result: r });
    start('c4'); block(); text('I\'m sending it now.');
    return result(uuid);
  }
  start('m9'); block(); text(`echo: ${said}`);
  return result(uuid);
}

/**
 * Claude Code folding a message sent while a turn is still running into that turn (2026-11-20, V1): the reply answers it,
 * and the result names every message the turn consumed (`user_message_uuids`, the newest last), as the Agent SDK's types
 * document. 'stall-fold': a typed turn keeps its own uuid, so the reply's frames carry no new stamp and the result's
 * `user_message_uuid` is the stalled turn's own. 'stall-stamped': the reply's first frame is stamped with the folded
 * message (as the SDK documents for a turn the fold takes the echo over, and for a merged batch's first frame), and the
 * result's `user_message_uuid` is the folded one, the last.
 */
let stalled = null;
function fold(s, uuid, said) {
  const both = [s.uuid, uuid];
  if (s.said === 'stall-stamped') msg({ type: 'stream_event', user_message_uuid: uuid, user_message_uuids: both, event: { type: 'message_start', message: { id: 'm11', type: 'message', role: 'assistant', content: [] } } });
  else start('m11');
  block(); text(`echo: ${said}`);
  result(s.said === 'stall-stamped' ? uuid : s.uuid, { user_message_uuids: both });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  record({ event: 'in', message: m });
  if (mode === 'refuse-flag') return;
  if (m.type === 'control_response') { const w = waiting.get(m.response?.request_id); waiting.delete(m.response?.request_id); w?.(m.response); return; }
  if (m.type === 'control_request') {
    const r = m.request ?? {}, id = m.request_id;
    switch (r.subtype) {
      case 'initialize': SERVER = Array.isArray(r.sdkMcpServers) ? r.sdkMcpServers[0] : undefined; return control(id, {
        commands: mode === 'commands' ? [{ name: 'review', description: 'x', argumentHint: '' }] : [], agents: [], output_style: 'default', available_output_styles: ['default'],
        models: [{ value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', description: 'stand-in', supportedEffortLevels: ['low', 'medium', 'high'] }],
        account: mode === 'api-key' ? { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' } : mode === 'token' ? { apiProvider: 'firstParty', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN' } : mode === 'bedrock' ? { apiProvider: 'bedrock' } : { apiProvider: 'firstParty', tokenSource: 'none' },
      });
      case 'get_hooks_listing':
        if (mode === 'no-hooks') return refuse(id, 'unknown control request');
        return control(id, { events: [], hooks: mode === 'listed-hook' ? [{ event: 'PreToolUse', matcher: '', source: 'userSettings', sourceLabel: 'User settings', type: 'command', displayText: 'x', commandText: 'x', contentLabel: 'Command', disabled: false }] : [], policy: { disabledByPolicy: false, managedOnly: false, pluginOnly: false, allDisabled: false, policyHookCount: mode === 'policy-hook' ? 1 : 0 }, safeMode: { managedHooksStillApply: false } });
      case 'get_context_usage': return control(id, {
        ...(mode === 'unreported' ? {} : { model: 'claude-haiku-5-5' }), memoryFiles: mode === 'memory' ? [{ path: 'C:\\Users\\owner\\.claude\\CLAUDE.md', type: 'User', tokens: 9000 }] : [],
        mcpTools: [...allowed.map((n) => ({ name: n, serverName: SERVER, tokens: 1 })), ...(mode === 'stray-tool' ? [{ name: 'mcp__maya__run', serverName: 'maya', tokens: 1 }] : [])],
        systemTools: mode === 'builtin-tools' ? [{ name: 'Bash', tokens: 1 }] : [], deferredBuiltinTools: [], agents: [], skills: { totalSkills: 0, includedSkills: 0, tokens: 0, skillFrontmatter: [] }, slashCommands: { totalCommands: 0, includedCommands: 0, tokens: 0 },
      });
      case 'mcp_status': {
        const listed = await mcp('tools/list');
        record({ event: 'tools', tools: listed?.result?.tools ?? null });
        const names = (listed?.result?.tools ?? []).map((t) => ({ name: t.name }));
        return control(id, { mcpServers: [...(SERVER ? [{ name: SERVER, status: mode === 'server-failed' ? 'failed' : 'connected', tools: names }] : []), ...(mode === 'stray-server' ? [{ name: 'maya', status: 'connected', tools: [] }] : [])] });
      }
      case 'interrupt': {
        control(id, {});
        const a = active;
        active = null;
        if (a) {
          if (a.said.startsWith('stall')) { stalled = a; return; }
          if (a.said === 'slow-tool') { const late = await mcp('tools/call', { name: 'list_agents', arguments: {} }); record({ event: 'late-tool', result: late }); }
          result(a.uuid, { terminal_reason: 'aborted_streaming' });
        }
        return;
      }
      default: return control(id, {});
    }
  }
  if (m.type === 'user') {
    const said = typeof m.message?.content === 'string' ? m.message.content : '';
    if (stalled) { const s = stalled; stalled = null; return void fold(s, m.uuid, said); }
    void turn(m.uuid, said);
  }
});
// Claude Code leaves when its input closes; 'stubborn' does not, so only its handle or job can end it
rl.on('close', () => { record({ event: 'stdin-closed' }); if (mode !== 'stubborn') process.exit(0); });
if (mode === 'stubborn') { process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000); }
