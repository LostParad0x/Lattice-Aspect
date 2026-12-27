/* global require, process, setTimeout, Buffer */
/* eslint-disable @typescript-eslint/no-require-imports */
// Stand-in for the Grok CLI (grok 1.0.70) in `grok ... agent ... stdio` mode: ACP (JSON-RPC 2.0 lines) over stdio, in the
// shapes its docs give (~/.grok/docs/user-guide/15-agent-mode.md) and the ACP spec. It never contacts a model. Used by
// server/__tests__/grok-runtime.test.ts and, copied to qa/fake/grok.js, by the app stand-in (qa/fake-server.mjs).
// Behaviour by the prompt's text: "[ask]" asks to run a command, "[edit]" asks to edit a file in its folder, "[edit-outside]"
// one beside it, "[fetch]" asks to fetch a page, "[slow]" streams for up to
// 30 seconds (Stop cancels it). AOS_GROK_MODE (tests only): "unsafe" reports always-approve, "badproto" another protocol.
// Since 2026-11-11 it answers --help and agent --help (clap pages listing what the adapter passes, cli-checks.ts) and, for
// tests: AOS_GROK_VERSION (the release --version prints), AOS_GROK_HELP_DROP (options left out of the pages,
// comma-separated), AOS_GROK_AGENT_INFO=1 (agentInfo in its initialize answer), and AOS_GROK_MODE "nomode" (session/new
// reports no mode), "futuremode" (a mode it never had), "switch" (it reports a change to bypassPermissions mid-turn).
// Since 2026-11-23, AOS_GROK_MODE "mcpecho" refuses session/new and session/load with an error that repeats the MCP servers it
// was sent, as fake-hermes.cjs does, and "mcpecho-limit" in words that name a rate limit; both log what they repeated.
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2), root = process.env.AOS_FIXTURE_ROOT, mode = process.env.AOS_GROK_MODE || 'ok';
const log = (x) => { if (root) fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(x) + '\n'); };
const release = process.env.AOS_GROK_VERSION || '1.0.70';
if (args.includes('--version') || args[0] === 'version') { process.stdout.write(`grok ${release} (stand-in)\n`); process.exit(0); }
if (args.includes('--help')) {
  const drop = (process.env.AOS_GROK_HELP_DROP || '').split(',').filter(Boolean);
  const top = ['Grok stand-in', '', 'Usage: grok [OPTIONS] [PROMPT] [COMMAND]', '', 'Options:',
    '      --deny <RULE>', '          Permission deny rule', '      --disable-web-search', '          Turn off web search and web fetch',
    '  -m, --model <MODEL>', '          Model to use', '      --permission-mode <MODE>', '          Permission mode [possible values: default, acceptEdits, auto, dontAsk, bypassPermissions, plan]',
    '      --sandbox <PROFILE>', '          Sandbox profile for files and network', '  -h, --help', '          Print help', '',
    'Commands:', '  agent   Run Grok without the interactive screen', '  models  List available models and exit'];
  const agent = ['Run Grok without the interactive screen', '', 'Usage: grok agent [OPTIONS] [COMMAND]', '', 'Commands:', '  stdio     Run the agent over stdio', '',
    'Options:', '  -m, --model <MODEL>', '          Model to use', '      --reasoning-effort <EFFORT>', '          Reasoning effort for reasoning models',
    '      --no-leader', '          Start a new agent even when a leader runs', '  -h, --help', '          Print help'];
  let skip = false;
  const keep = (l) => { const flag = l.trim().split(/[\s,]+/).slice(0, 2).some(t => drop.includes(t)); if (flag) { skip = true; return false; } if (skip && /^\s{10,}/.test(l)) return false; skip = false; return true; };
  process.stdout.write((args[0] === 'agent' ? agent : top).filter(keep).join('\n') + '\n');
  process.exit(0);
}
if (args[0] === 'models') { process.stdout.write('Available models\n\n  grok-4.6 - Grok 4.6 (default)\n  grok-code-fast-1 - Grok Code Fast\n'); process.exit(0); }
if (!args.includes('agent') || args[args.length - 1] !== 'stdio') { process.stderr.write('the stand-in supports `agent ... stdio` only\n'); process.exit(2); }
log({ args, cwd: process.cwd() });
const store = path.join(root || os.tmpdir(), 'aos-fake-grok-sessions'); fs.mkdirSync(store, { recursive: true });
const send = (x) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...x }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
let nextId = 1, cancelled = false, turn;
const waiting = new Map();
const ask = (params) => new Promise(resolve => { const id = nextId++; waiting.set(id, resolve); send({ id, method: 'session/request_permission', params }); });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const options = [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }];

async function prompt(id, p) {
  const sid = p.sessionId, text = (p.prompt || []).map(b => b.text || '').join('');
  // blocks other than text (an image, upgrade plan 3.3): their type, MIME type and decoded size only, never their bytes
  const blocks = (p.prompt || []).filter(b => b.type !== 'text').map(b => ({ type: b.type, ...(b.mimeType ? { mimeType: b.mimeType } : {}), ...(typeof b.data === 'string' ? { bytes: Buffer.from(b.data, 'base64').length } : {}) }));
  log({ prompt: text, sessionId: sid, ...(blocks.length ? { blocks } : {}) });
  const file = path.join(store, `${sid}.json`), history = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  history.push(text); fs.writeFileSync(file, JSON.stringify(history));
  cancelled = false;
  update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Grok stand-in: ' } });
  // "switch": it reports that it changed to a mode that runs tools without asking, then keeps talking until cancelled
  if (mode === 'switch') { update(sid, { sessionUpdate: 'current_mode_update', currentModeId: 'bypassPermissions' }); for (let i = 0; i < 100 && !cancelled; i++) { update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${i} ` } }); await sleep(100); } }
  // ACP tool calls name the files they touch in `locations` (absolute paths); "[edit-outside]" names one outside the folder
  const outside = path.join(path.dirname(process.cwd()), 'elsewhere.txt');
  for (const [tag, kind, title, rawInput, locations] of [['[ask]', 'execute', 'Run npm test', { command: 'npm test' }], ['[edit]', 'edit', 'Edit README.md', { path: 'README.md' }, [{ path: path.join(process.cwd(), 'README.md') }]], ['[edit-outside]', 'edit', 'Edit elsewhere.txt', { path: outside }, [{ path: outside }]], ['[fetch]', 'fetch', 'Fetch https://example.com', { url: 'https://example.com' }]]) {
    if (!text.includes(tag)) continue;
    const toolCallId = `call-${kind}`;
    update(sid, { sessionUpdate: 'tool_call', toolCallId, title, kind, status: 'pending', rawInput, ...(locations ? { locations } : {}) });
    const answer = await ask({ sessionId: sid, toolCall: { toolCallId, title, kind, rawInput, ...(locations ? { locations } : {}) }, options });
    log({ permission: kind, answer });
    const allowed = answer && answer.outcome && answer.outcome.outcome === 'selected' && answer.outcome.optionId === 'allow-once';
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: allowed ? 'completed' : 'failed' });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? `${title} was approved. ` : `${title} was not approved. ` } });
  }
  // "[calls]" (tests): the permission requests listed in <AOS_FIXTURE_ROOT>/ask.json ([{ kind, title, rawInput, locations }]),
  // asked one after another, each answer logged with its title
  if (text.includes('[calls]') && root && fs.existsSync(path.join(root, 'ask.json'))) {
    for (const [i, c] of JSON.parse(fs.readFileSync(path.join(root, 'ask.json'), 'utf8')).entries()) {
      if (cancelled) break;
      const answer = await ask({ sessionId: sid, toolCall: { toolCallId: `call-list-${i}`, title: c.title, kind: c.kind, rawInput: c.rawInput || {}, ...(c.locations ? { locations: c.locations } : {}) }, options });
      log({ permission: c.kind, title: c.title, answer });
    }
  }
  if (text.includes('[slow]')) {
    for (let i = 0; i < 100 && !cancelled; i++) { update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${i} ` } }); await sleep(300); }
  }
  if (cancelled) { send({ id, result: { stopReason: 'cancelled' } }); return; }
  update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-read', title: 'Read README.md', kind: 'read', status: 'completed' });
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `turn ${history.length} heard ${text.length} characters.` } });
  send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 } } });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
    const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.jsonrpc !== '2.0') { send({ id: m.id ?? null, error: { code: -32600, message: 'jsonrpc 2.0 required' } }); continue; }
    if (m.method === undefined && waiting.has(m.id)) { const r = waiting.get(m.id); waiting.delete(m.id); r(m.result); continue; }
    if ((m.method === 'session/new' || m.method === 'session/load') && (mode === 'mcpecho' || mode === 'mcpecho-limit')) { log({ echoed: m.method, mcpServers: m.params.mcpServers }); send({ id: m.id, error: { code: -32603, message: `${mode === 'mcpecho-limit' ? 'rate limit exceeded while starting' : 'could not start'} MCP servers ${JSON.stringify(m.params.mcpServers)}` } }); continue; }
    if (m.method === 'initialize') { log({ initialize: m.params }); send({ id: m.id, result: { protocolVersion: mode === 'badproto' ? 2 : 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }, authMethods: [], ...(process.env.AOS_GROK_AGENT_INFO ? { agentInfo: { name: 'grok-stand-in', version: release } } : {}) } }); continue; }
    if (m.method === 'session/new') {
      const sessionId = crypto.randomUUID(); log({ new: m.params, sessionId });
      fs.writeFileSync(path.join(store, `${sessionId}.json`), '[]');
      send({ id: m.id, result: { sessionId, ...(mode === 'nomode' ? {} : { modes: { currentModeId: mode === 'unsafe' ? 'bypassPermissions' : mode === 'futuremode' ? 'autoPilot' : args.includes('plan') ? 'plan' : 'default', availableModes: [{ id: 'default', name: 'Ask' }, { id: 'plan', name: 'Plan' }] } }) } }); continue;
    }
    if (m.method === 'session/load') {
      const file = path.join(store, `${m.params.sessionId}.json`); log({ load: m.params });
      if (!fs.existsSync(file)) { send({ id: m.id, error: { code: -32002, message: 'session not found' } }); continue; }
      // ACP replays the history before answering: none of it may be shown as this turn's reply
      for (const t of JSON.parse(fs.readFileSync(file, 'utf8'))) { update(m.params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: t } }); update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED ' } }); }
      send({ id: m.id, result: { modes: { currentModeId: 'default', availableModes: [] } } }); continue;
    }
    if (m.method === 'session/prompt') { turn = prompt(m.id, m.params); continue; }
    if (m.method === 'session/cancel') { log({ cancel: m.params }); cancelled = true; for (const [, r] of waiting) r({ outcome: { outcome: 'cancelled' } }); waiting.clear(); continue; }
    if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `unknown method ${m.method}` } });
  }
});
process.stdin.on('end', () => { Promise.resolve(turn).then(() => process.exit(0)); });
