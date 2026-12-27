// Stand-in for `codex app-server --listen stdio://` as the voice brain uses it (server/voice/talk/brain/codex.ts): JSON-RPC
// lines on stdin/stdout. It never starts Codex or reaches the network. Arguments: the log file, the mode, the MCP server
// names the owner's configuration has ('-' for none), then the launch the brain passed. Every message it receives, the
// launch and the environment it was given are written to the log, so a test sees exactly what the brain sent.
import fs from 'node:fs';
import process from 'node:process';
import readline from 'node:readline';
import { setInterval } from 'node:timers';

const [log, mode, serverList, ...launch] = process.argv.slice(2);
const record = (entry) => fs.appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
const keys = Object.keys(process.env).map((k) => k.toUpperCase());
record({ event: 'spawn', cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()), launch, env: { keys, openai: keys.includes('OPENAI_API_KEY'), codexKey: keys.includes('CODEX_API_KEY'), anthropic: keys.some((k) => k.startsWith('ANTHROPIC')), codexHome: process.env.CODEX_HOME ?? null } });

// what the launch switched off or on, read the way Codex would read it
const configured = serverList && serverList !== '-' ? serverList.split(',') : [];
const extra = mode === 'extra-server' ? ['from_profile'] : [];
const settings = new Map();
const disabled = new Set();
for (let i = 0; i < launch.length; i++) {
  if (launch[i] === '-c') { const [k, ...v] = launch[i + 1].split('='); settings.set(k, v.join('=')); i++; }
  else if (launch[i] === '--disable') { disabled.add(launch[i + 1]); i++; }
}
const serverOff = (n) => settings.get(`mcp_servers.${n}.enabled`) === 'false' && !(mode === 'server-stays-on' && n === configured[0]);
const servers = [...configured, ...extra];
const feature = (n) => disabled.has(n) ? false : settings.has(`features.${n}`) ? settings.get(`features.${n}`) === 'true' : true;

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
let nextServerId = 1000;
const waiting = new Map();
const ask = (method, params) => new Promise((resolve) => { const id = nextServerId++; waiting.set(id, resolve); send({ id, method, params }); });
const THREAD = `thread-${process.pid}`;
let turns = 0;
let active = null;
let stale = null;

async function runTurn(turnId, text) {
  const note = (method, params) => send({ method, params: { threadId: THREAD, turnId, ...params } });
  const done = (status = 'completed') => { if (active?.id === turnId) active = null; send({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: turnId, status, ...(status === 'failed' ? { error: { message: 'stand-in failure' } } : {}) } } }); };
  note('turn/started', { turn: { id: turnId } });
  if (text === 'die') { record({ event: 'dying' }); process.exit(3); }
  if (text === 'hello') {
    note('item/started', { item: { id: 'm1', type: 'agentMessage' } });
    note('item/agentMessage/delta', { itemId: 'm1', delta: 'Hi ' });
    note('item/agentMessage/delta', { itemId: 'm1', delta: 'there.' });
    note('item/completed', { item: { id: 'm1', type: 'agentMessage', text: 'Hi there.' } });
    note('item/started', { item: { id: 'm2', type: 'agentMessage' } });
    note('item/completed', { item: { id: 'm2', type: 'agentMessage', text: 'Second block.' } });
    return done();
  }
  if (text === 'tool') {
    const r = await ask('item/tool/call', { threadId: THREAD, turnId, callId: 'call-1', tool: 'list_agents', arguments: '{"filter":"busy"}' });
    record({ event: 'tool-result', result: r });
    note('item/agentMessage/delta', { itemId: 'm1', delta: `Result: ${r.result?.contentItems?.[0]?.text}` });
    return done();
  }
  if (text === 'foreign') {
    const a = await ask('item/commandExecution/requestApproval', { threadId: THREAD, turnId, itemId: 'i1', command: 'rm -rf /' });
    const b = await ask('item/tool/call', { threadId: THREAD, turnId, callId: 'call-2', tool: 'shell', arguments: '{}' });
    const c = await ask('item/tool/call', { threadId: THREAD, turnId, callId: 'call-3', tool: 'list_agents', namespace: 'mcp', arguments: '{}' });
    record({ event: 'foreign-results', results: [a, b, c] });
    note('item/agentMessage/delta', { itemId: 'm1', delta: 'done' });
    return done();
  }
  // joining halves (2026-11-18): a turn that says nothing until it is interrupted
  if (text === 'silent') { active = { id: turnId, done }; return; }
  if (text === 'slow') {
    note('item/agentMessage/delta', { itemId: 'm1', delta: 'Thinking' });
    active = { id: turnId, done };
    return;
  }
  if (text === 'stale') {
    // a turn that ignores its interrupt and goes on: its late events come when the next turn starts (turn/start below)
    note('item/agentMessage/delta', { itemId: 'm1', delta: 'Working' });
    stale = { id: turnId, note, done };
    return;
  }
  if (text === 'fail') return done('failed');
  if (text === 'reroute') {
    // Codex moved the thread to another model mid-call
    send({ method: 'model/rerouted', params: { threadId: THREAD, turnId, fromModel: 'gpt-6.1-terra', toModel: 'gpt-6.2-sol', reason: 'stand-in' } });
    note('item/agentMessage/delta', { itemId: 'm1', delta: 'Moved.' });
    return done();
  }
  // the claim check (2026-11-23, list 2), asked through the planner (the owner's words end the turn's text): words, a tool
  // call, then a reply in a second message that claims it was done; a claim with no tool call; arguments that are not JSON
  if (/\bclaim-after-tool\b/.test(text)) {
    note('item/started', { item: { id: 'c0', type: 'agentMessage' } });
    note('item/agentMessage/delta', { itemId: 'c0', delta: 'Let me check. ' });
    const r = await ask('item/tool/call', { threadId: THREAD, turnId, callId: 'call-claim', tool: 'list_agents', arguments: '{}' });
    record({ event: 'tool-result', result: r });
    note('item/started', { item: { id: 'c1', type: 'agentMessage' } });
    note('item/agentMessage/delta', { itemId: 'c1', delta: 'I\'ve sent it to Kepler.' });
    return done();
  }
  if (/\bclaim-no-tool\b/.test(text)) { note('item/agentMessage/delta', { itemId: 'c2', delta: 'Done. I\'ve messaged Kepler.' }); return done(); }
  if (/\bclaim-bad-args\b/.test(text)) {
    const r = await ask('item/tool/call', { threadId: THREAD, turnId, callId: 'call-bad', tool: 'list_agents', arguments: '{not json' });
    record({ event: 'tool-result', result: r });
    note('item/agentMessage/delta', { itemId: 'c3', delta: 'I\'m sending it now.' });
    return done();
  }
  note('item/agentMessage/delta', { itemId: 'm1', delta: `echo: ${text}` });
  return done();
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  record({ event: 'in', message: m });
  if (m.id !== undefined && m.method === undefined) { const w = waiting.get(m.id); waiting.delete(m.id); w?.(m); return; }
  const reply = (result) => send({ id: m.id, result });
  const refuse = (message) => send({ id: m.id, error: { code: -32600, message } });
  switch (m.method) {
    case 'initialize': return reply({ userAgent: 'stand-in/0.0' });
    case 'initialized': return;
    case 'account/read': return reply(mode === 'signed-out' ? { account: null, requiresOpenaiAuth: true } : { account: { type: 'chatgpt', planType: 'pro' }, requiresOpenaiAuth: true });
    case 'config/read': return reply({ config: { notify: mode === 'notify-set' ? ['notify.exe'] : [], mcp_servers: Object.fromEntries(servers.map((n) => [n, { enabled: !serverOff(n) }])) } });
    // two pages, as a long list comes
    case 'model/list': return reply(m.params?.cursor ? { data: [{ model: 'gpt-6-luna', displayName: 'GPT-6-Luna', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }], inputModalities: ['text'] }], nextCursor: null } : { data: [{ model: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], inputModalities: ['text', 'image'] }], nextCursor: 'next' });
    case 'thread/start': {
      // instructionSources as Codex 0.169 reports it: the files of instructions loaded for the thread (the owner's global
      // AGENTS.md in its Codex home in 'global-agents'; an older Codex that does not report it in 'no-sources')
      const sources = mode === 'global-agents' ? { instructionSources: [`${process.env.CODEX_HOME}\\AGENTS.md`] } : mode === 'no-sources' ? {} : { instructionSources: [] };
      // the model and effort the thread runs with, as Codex answers them ('unreported': a Codex that names neither)
      const effort = settings.has('model_reasoning_effort') ? JSON.parse(settings.get('model_reasoning_effort')) : null;
      const ran = mode === 'unreported' ? {} : { model: m.params.model ?? 'stand-in-default', reasoningEffort: effort };
      return reply({ thread: { id: THREAD }, ...ran, sandbox: { type: mode === 'sandbox-open' ? 'dangerFullAccess' : 'readOnly' }, approvalPolicy: 'never', ...sources });
    }
    case 'mcpServerStatus/list': return reply({ data: servers.map((n) => ({ name: n, runtimeStatus: serverOff(n) ? 'disabled' : 'connected', tools: serverOff(n) ? {} : { t: {} } })), nextCursor: null });
    case 'experimentalFeature/list': {
      // unified_exec as Codex 0.169 reports it: on whatever the launch says (the 'unified-exec-*' modes); shell_tool follows
      // the launch in 'unified-exec-forced', stays on in 'unified-exec-shell-on' and is not listed in 'unified-exec-no-shell-row'
      const forced = mode.startsWith('unified-exec-');
      const names = ['hooks', 'shell_tool', 'apps', 'code_mode_host', 'memories', 'tool_search', ...(forced ? ['unified_exec'] : [])].filter((n) => !(mode === 'unified-exec-no-shell-row' && n === 'shell_tool'));
      const on = (n) => (mode === 'hooks-on' && n === 'hooks') || (forced && n === 'unified_exec') || (mode === 'unified-exec-shell-on' && n === 'shell_tool') ? true : feature(n);
      return reply({ data: names.map((n) => ({ name: n, stage: 'stable', enabled: on(n) })), nextCursor: null });
    }
    case 'turn/start': {
      const id = `turn-${++turns}`;
      if (stale) {
        // the stale turn's late events, all before this turn's id is answered: text, a tool call, then its completion
        const old = stale; stale = null;
        void (async () => {
          old.note('item/agentMessage/delta', { itemId: 'm9', delta: 'LATE TEXT' });
          const r = await ask('item/tool/call', { threadId: THREAD, turnId: old.id, callId: 'late-1', tool: 'list_agents', arguments: '{}' });
          record({ event: 'late-tool-result', result: r });
          old.done('completed');
          reply({ turn: { id } });
          void runTurn(id, m.params.input?.[0]?.text ?? '');
        })();
        return;
      }
      reply({ turn: { id } });
      void runTurn(id, m.params.input?.[0]?.text ?? '');
      return;
    }
    case 'turn/interrupt': {
      reply({});
      if (active && active.id === m.params.turnId) active.done('interrupted');
      return;
    }
    default: return refuse(`unknown method ${m.method}`);
  }
});
// Codex leaves when its input closes; 'stubborn' does not, so only its job or handle can end it
rl.on('close', () => { record({ event: 'stdin-closed' }); if (mode !== 'stubborn') process.exit(0); });
if (mode === 'stubborn') setInterval(() => undefined, 1000);
