// Stand-in for vendor/hermes-live-voice/dashboard/headless_stdio.py (interface v1) in tests: JSON lines on stdin/stdout,
// behaviour chosen by FAKE_LIVE_MODE. It never starts Codex or reaches the network. It records every request, and the
// environment it was given, to FAKE_LIVE_LOG so a test can see exactly what the worker received.
import fs from 'node:fs';
import process from 'node:process';
import readline from 'node:readline';

const mode = process.env.FAKE_LIVE_MODE ?? 'ok';
const log = process.env.FAKE_LIVE_LOG;
const record = (entry) => { if (log) fs.appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`); };
record({ event: 'spawn', env: { openai: 'OPENAI_API_KEY' in process.env, codexKey: 'CODEX_API_KEY' in process.env, binary: process.env.TALK_CODEX_BINARY, headless: process.env.TALK_DESKTOP_HEADLESS_CLIENT_ONLY } });
let started = 0;
let active = null;
const reply = (id, body) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  record({ event: 'request', method: req.method, params: req.method === 'plugin/realtime/start' ? { model: req.params.model, voice: req.params.voice } : req.params });
  if (req.method === 'plugin/status') return reply(req.id, { result: { interfaceVersion: 1, ok: true, model: 'gpt-live-1-codex', handoff: 'client', active: !!active, audit: { items: { agentMessage: 2, ...(process.env.FAKE_LIVE_TOOLS ? { mcpToolCall: Number(process.env.FAKE_LIVE_TOOLS) } : {}) }, declined: 1, mcp: {} } } });
  if (req.method === 'plugin/realtime/start') {
    started += 1;
    if (mode === 'hang') return;
    if (mode === 'crash') process.exit(3);
    if (mode === 'auth-always' || (mode === 'auth-once' && process.env.FAKE_LIVE_FIRST !== 'done' && !fs.existsSync(`${log}.auth`))) {
      if (mode === 'auth-once') fs.writeFileSync(`${log}.auth`, 'x');
      return reply(req.id, { error: { message: 'Backend session error (RuntimeError)', code: 'auth' } });
    }
    if (mode === 'quota') return reply(req.id, { error: { message: 'Backend session error (RuntimeError)', code: 'quota' } });
    active = `thread-${process.pid}-${started}`;
    return reply(req.id, { result: { answer: 'v=0\r\nanswer\r\n', threadId: active, realtimeSessionId: 'rt-1', version: 'v3', handoff: 'client' } });
  }
  if (req.method === 'plugin/realtime/interrupt') return reply(req.id, active && req.params.threadId === active ? { result: { ok: true } } : { error: { message: 'No matching active voice session', code: 'protocol' } });
  if (req.method === 'plugin/realtime/stop') { active = null; return reply(req.id, { result: { ok: true } }); }
  if (req.method === 'plugin/interpret') return reply(req.id, { result: { text: req.params.prepare ? 'ready' : JSON.stringify({ action: 'open_panel', args: { panel: 'canvas' } }), ms: 12 } });
  if (req.method === 'plugin/shutdown') { active = null; reply(req.id, { result: { ok: true } }); record({ event: 'exit' }); process.exit(0); }
  reply(req.id, { error: { message: 'Unsupported headless method', code: 'protocol' } });
});
rl.on('close', () => { record({ event: 'stdin-closed' }); process.exit(0); });
