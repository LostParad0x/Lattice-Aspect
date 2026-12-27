/* global require, process, setTimeout, Buffer */
/* eslint-disable @typescript-eslint/no-require-imports */
// Stand-in for Hermes Agent's `hermes acp` (WP11b, 2026-11-04): ACP (JSON-RPC 2.0 lines) over stdio, in the shapes its own
// adapter uses (hermes-agent/acp_adapter/gateway_server.py, permissions.py, edit_approval.py, modes.py on the owner’s PC, read
// only): agentInfo hermes-agent, session ids that are not UUIDs, a model picker in session/new and session/load, modes
// default / accept_edits / dont_ask, permission options allow_once / allow_session / allow_always / deny / deny_always.
// It never contacts a model or a Hermes gateway. Used by server/__tests__/hermes-runtime.test.ts and, copied to
// qa/fake/hermes.js, by the app stand-in (qa/fake-server.mjs). By the prompt's text: "[ask]" asks to run a command,
// "[edit]" asks to edit a file, "[slow]" streams for up to 30 seconds (Stop cancels it), "[die]" (upgrade plan 4.5) exits
// in the middle of its reply without answering the prompt, as a viewer that crashed. AOS_HERMES_MODE (tests only):
// "unsafe" reports Don't Ask, "badproto" another protocol, "other" another program. <AOS_FIXTURE_ROOT>/hermes-replies.json
// (upgrade plan 4.5, tests only): a list of replies, each prompt taking the first: { text } replies with that text in place
// of its usual line, { die } sends that text and exits as "[die]" does, { slow: true } streams as "[slow]" does.
// AOS_HERMES_MCP (2026-11-11, tests only): the MCP transports beside stdio its initialize answer declares, "http", "sse" or
// "http,sse" (agentCapabilities.mcpCapabilities); absent, none is declared. AOS_HERMES_MODE "mcpecho" refuses session/new
// and session/load with an error that repeats the MCP servers it was sent, as a careless runtime might; "mcpecho-limit"
// does the same in words that name a rate limit (review of 2026-11-11: those words become a limit's words). Since
// 2026-11-23 it logs the servers it repeated (`echoed`, `mcpServers`), so a test knows the exact words it refused with.
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2), root = process.env.AOS_FIXTURE_ROOT, mode = process.env.AOS_HERMES_MODE || 'ok';
const mcpDeclared = (process.env.AOS_HERMES_MCP || '').split(',').filter(Boolean);
const log = (x) => { if (root) fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(x) + '\n'); };
if (args.includes('--version')) { process.stdout.write('Hermes Agent v0.22.5 (stand-in)\n'); process.exit(0); }
if (args[args.length - 1] !== 'acp') { process.stderr.write('the stand-in supports `hermes acp` only\n'); process.exit(2); }
log({ args, cwd: process.cwd() });
const store = path.join(root || os.tmpdir(), 'aos-fake-hermes-sessions'); fs.mkdirSync(store, { recursive: true });
const send = (x) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...x }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
let nextId = 1, cancelled = false, running = false, turn;
const waiting = new Map();
const ask = (params) => new Promise(resolve => { const id = nextId++; waiting.set(id, resolve); send({ id, method: 'session/request_permission', params }); });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const models = (current) => ({ availableModels: [{ modelId: 'custom:qwen3.8-27b-q6', name: 'Qwen 3.8 27B (LAN)' }, { modelId: 'strata-r9700:qwen3.8-flash-next-iq3_xxs', name: 'Qwen 3.8 Flash Next (Strata)' }], currentModelId: current });
const modes = () => ({ currentModeId: mode === 'unsafe' ? 'dont_ask' : 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept_edits', name: 'Accept Edits' }, { id: 'dont_ask', name: "Don't Ask" }] });
const file = (sid) => path.join(store, `${sid.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
const load = (sid) => (fs.existsSync(file(sid)) ? JSON.parse(fs.readFileSync(file(sid), 'utf8')) : undefined);
const commandOptions = [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'allow_session', kind: 'allow_always', name: 'Allow for session' }, { optionId: 'allow_always', kind: 'allow_always', name: 'Allow always' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }, { optionId: 'deny_always', kind: 'reject_always', name: 'Deny always' }];
const editOptions = [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow edit' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }];

async function prompt(id, p) {
  const sid = p.sessionId, text = (p.prompt || []).map(b => b.text || '').join('');
  const s = load(sid);
  if (!s) { send({ id, error: { code: -32002, message: 'not_found' } }); return; }
  // blocks other than text (an image, upgrade plan 3.3): their type, MIME type and decoded size only, never their bytes
  const blocks = (p.prompt || []).filter(b => b.type !== 'text').map(b => ({ type: b.type, ...(b.mimeType ? { mimeType: b.mimeType } : {}), ...(typeof b.data === 'string' ? { bytes: Buffer.from(b.data, 'base64').length } : {}) }));
  log({ prompt: text, sessionId: sid, model: s.model, ...(blocks.length ? { blocks } : {}) });
  s.turns.push(text); fs.writeFileSync(file(sid), JSON.stringify(s));
  cancelled = false; running = true;
  // the next scripted reply, when the test listed some (taken from the front of the list, the rest written back)
  let scripted;
  const queued = root ? path.join(root, 'hermes-replies.json') : undefined;
  if (queued && fs.existsSync(queued)) { const list = JSON.parse(fs.readFileSync(queued, 'utf8')); if (list.length) { scripted = list.shift(); fs.writeFileSync(queued, JSON.stringify(list)); log({ scripted }); } }
  update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hermes stand-in: ' } });
  // a viewer that crashes in the middle of its reply: part of it sent, the prompt never answered, the process gone
  if (text.includes('[die]') || (scripted && scripted.die !== undefined)) {
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: scripted && scripted.die ? scripted.die : 'half a reply' } });
    log({ died: sid });
    setTimeout(() => process.exit(1), 100);
    return;
  }
  // "[switch]" (2026-11-11): it reports a change to its Accept Edits mode mid-turn, then keeps talking until cancelled
  if (text.includes('[switch]')) { update(sid, { sessionUpdate: 'current_mode_update', currentModeId: 'accept_edits' }); for (let i = 0; i < 100 && !cancelled; i++) { update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${i} ` } }); await sleep(100); } }
  // an edit names its file in ACP `locations` (an absolute path in its folder), the protocol's shape; whether Hermes' own
  // adapter fills it is not measured
  for (const [tag, kind, title, rawInput, options, locations] of [['[ask]', 'execute', 'Run tests: npm test', { command: 'npm test', description: 'Run tests' }, commandOptions], ['[edit]', 'edit', 'Edit README.md', { path: 'README.md' }, editOptions, [{ path: path.join(process.cwd(), 'README.md') }]]]) {
    if (!text.includes(tag)) continue;
    const toolCallId = `perm-check-${kind}`;
    const answer = await ask({ sessionId: sid, toolCall: { toolCallId, title, kind, status: 'pending', rawInput, ...(locations ? { locations } : {}) }, options });
    log({ permission: kind, answer });
    const allowed = answer && answer.outcome && answer.outcome.outcome === 'selected' && answer.outcome.optionId === 'allow_once';
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: allowed ? 'completed' : 'failed' });
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? `${title} was approved. ` : `${title} was not approved. ` } });
  }
  // "[calls]" (tests): the permission requests listed in <AOS_FIXTURE_ROOT>/ask.json ([{ kind, title, rawInput, locations }]),
  // asked one after another, each answer logged with its title
  if (text.includes('[calls]') && root && fs.existsSync(path.join(root, 'ask.json'))) {
    for (const [i, c] of JSON.parse(fs.readFileSync(path.join(root, 'ask.json'), 'utf8')).entries()) {
      if (cancelled) break;
      const answer = await ask({ sessionId: sid, toolCall: { toolCallId: `perm-list-${i}`, title: c.title, kind: c.kind, status: 'pending', rawInput: c.rawInput || {}, ...(c.locations ? { locations: c.locations } : {}) }, options: commandOptions });
      log({ permission: c.kind, title: c.title, answer });
    }
  }
  if (text.includes('[slow]') || (scripted && scripted.slow)) {
    for (let i = 0; i < 100 && !cancelled; i++) { update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${i} ` } }); await sleep(300); }
  }
  running = false;
  if (cancelled) { send({ id, result: { stopReason: 'cancelled' } }); return; }
  update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-read', title: 'read_file: README.md', kind: 'read', status: 'completed' });
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: scripted && typeof scripted.text === 'string' ? scripted.text : `turn ${s.turns.length} on ${s.model} heard ${text.length} characters.` } });
  update(sid, { sessionUpdate: 'usage_update', used: 1200, size: 262144 });
  send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 34, totalTokens: 1234, cachedReadTokens: 1100 } } });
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
    if (m.method === 'initialize') { log({ initialize: m.params }); send({ id: m.id, result: { protocolVersion: mode === 'badproto' ? 2 : 1, agentInfo: { name: mode === 'other' ? 'some-other-agent' : 'hermes-agent', version: '0.22.5' }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { fork: {}, list: {}, resume: {} }, ...(mcpDeclared.length ? { mcpCapabilities: { http: mcpDeclared.includes('http'), sse: mcpDeclared.includes('sse') } } : {}) }, authMethods: [] } }); continue; }
    if ((m.method === 'session/new' || m.method === 'session/load') && (mode === 'mcpecho' || mode === 'mcpecho-limit')) { log({ echoed: m.method, mcpServers: m.params.mcpServers }); send({ id: m.id, error: { code: -32603, message: `${mode === 'mcpecho-limit' ? 'rate limit exceeded while starting' : 'could not start'} MCP servers ${JSON.stringify(m.params.mcpServers)}` } }); continue; }
    if (m.method === 'session/new') {
      const sessionId = `20261104_${crypto.randomBytes(6).toString('hex')}`; log({ new: m.params, sessionId });
      fs.writeFileSync(file(sessionId), JSON.stringify({ cwd: m.params.cwd, model: 'custom:qwen3.8-27b-q6', turns: [] }));
      send({ id: m.id, result: { sessionId, models: models('custom:qwen3.8-27b-q6'), modes: modes() } }); continue;
    }
    if (m.method === 'session/load') {
      const s = load(m.params.sessionId); log({ load: m.params });
      if (!s) { send({ id: m.id, error: { code: -32002, message: 'not_found' } }); continue; }
      // ACP replays the history before answering: none of it may be shown as this turn's reply
      for (const t of s.turns) { update(m.params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: t } }); update(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED ' } }); }
      send({ id: m.id, result: { models: models(s.model), modes: modes() } }); continue;
    }
    if (m.method === 'session/set_model') {
      const s = load(m.params.sessionId); log({ setModel: m.params });
      if (!s || running) { send({ id: m.id, error: { code: -32603, message: running ? 'busy' : 'not_found' } }); continue; }
      s.model = m.params.modelId; fs.writeFileSync(file(m.params.sessionId), JSON.stringify(s)); send({ id: m.id, result: {} }); continue;
    }
    if (m.method === 'session/prompt') { turn = prompt(m.id, m.params); continue; }
    if (m.method === 'session/cancel') { log({ cancel: m.params }); cancelled = true; for (const [, r] of waiting) r({ outcome: { outcome: 'cancelled' } }); waiting.clear(); continue; }
    if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `unknown method ${m.method}` } });
  }
});
process.stdin.on('end', () => { Promise.resolve(turn).then(() => process.exit(0)); });
