/**
 * A stand-in for Codex's app-server daemon behind `codex app-server proxy`. It handles the WebSocket upgrade, JSON-RPC
 * (initialize, thread/start, turn/start and turn/interrupt), writes rollouts like the real daemon and, when the fake
 * Codex index (state_5.sqlite beside the sessions folder) exists, records each thread there as an app thread.
 * It is plain JavaScript, so a fake CLI can include it. Messages containing SLOW take five seconds, FAIL fails the turn,
 * and FAKE_CODEX_DAEMON_DOWN=1 makes the proxy exit as if no daemon were running.
 */
export const FAKE_DAEMON = String.raw`
function fakeDaemon() {
  const fs = require('fs'), path = require('path'), crypto = require('crypto');
  if (process.env.FAKE_CODEX_DAEMON_DOWN === '1') { process.stderr.write('Error: failed to connect to socket (the fake daemon is down)\n'); process.exit(1); }
  const sessions = process.env.AGENTIC_OS_CODEX_SESSIONS;
  const home = path.dirname(sessions);
  let head = Buffer.alloc(0), buf = Buffer.alloc(0), upgraded = false;
  const threads = new Map();
  const frame = (obj) => {
    const payload = Buffer.from(JSON.stringify(obj));
    const len = payload.length;
    let h;
    if (len < 126) h = Buffer.from([0x81, len]);
    else if (len < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(len, 2); }
    else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
    process.stdout.write(Buffer.concat([h, payload]));
  };
  const reply = (id, result) => frame({ id, result });
  const note = (method, params) => frame({ method, params });
  const rec = (t, o) => fs.appendFileSync(t.file, JSON.stringify(Object.assign({ timestamp: new Date().toISOString() }, o)) + '\n');
  function onMessage(m) {
    if (m.method === 'initialize') return reply(m.id, { userAgent: 'fake-codex-daemon', codexHome: home, platformFamily: 'windows', platformOs: 'windows' });
    if (m.method === 'thread/start') {
      const p = m.params || {};
      const id = crypto.randomUUID();
      const dir = path.join(sessions, '2026', '10', '02');
      fs.mkdirSync(dir, { recursive: true });
      const t = { id, file: path.join(dir, 'rollout-2026-10-02T09-30-00-' + id + '.jsonl'), cwd: p.cwd, sandbox: p.sandbox || 'read-only', model: p.model || 'fake-codex', approval: p.approvalPolicy };
      threads.set(id, t);
      rec(t, { type: 'session_meta', payload: { id, cwd: p.cwd, originator: 'agentic_os', thread_source: 'user' } });
      try {
        const dbFile = path.join(home, 'state_5.sqlite');
        if (fs.existsSync(dbFile)) {
          const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(dbFile);
          db.prepare("insert into threads (id, rollout_path, source, cwd, title, archived) values (?, ?, 'vscode', ?, null, 0)").run(id, t.file, p.cwd || '');
          db.close();
        }
      } catch (e) { /* no fake index to record in */ }
      note('thread/started', { thread: { id } });
      return reply(m.id, { thread: { id, source: 'vscode' }, model: t.model, sandbox: { type: t.sandbox }, approvalPolicy: t.approval, cwd: p.cwd });
    }
    if (m.method === 'turn/start') {
      const p = m.params || {};
      const t = threads.get(p.threadId);
      if (!t) return frame({ id: m.id, error: { code: -32600, message: 'unknown thread' } });
      const text = (p.input || []).map((i) => i.text || '').join('\n');
      const turnId = crypto.randomUUID();
      t.turn = { id: turnId, done: false };
      reply(m.id, { turn: { id: turnId, status: 'inProgress' } });
      rec(t, { type: 'turn_context', payload: { cwd: t.cwd, model: t.model, effort: p.effort || 'medium', sandbox_policy: { type: t.sandbox }, approval_policy: t.approval } });
      rec(t, { type: 'event_msg', payload: { type: 'task_started' } });
      rec(t, { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
      note('turn/started', { threadId: t.id, turn: { id: turnId } });
      const finish = () => {
        if (t.turn.done) return;
        t.turn.done = true;
        if (text.includes('FAIL')) {
          rec(t, { type: 'event_msg', payload: { type: 'turn_aborted', reason: 'failed' } });
          return note('turn/completed', { threadId: t.id, turn: { id: turnId, status: 'failed', error: { message: 'fake failure requested' } } });
        }
        if (text.includes('RUNCMD')) {
          // a command item, as the real daemon reports it live (item/started, item/completed) and records it in the rollout
          const item = { type: 'commandExecution', id: 'exec-fake-1', command: 'npm test', cwd: t.cwd, status: 'inProgress' };
          note('item/started', { threadId: t.id, turnId, item });
          const at = Date.now();
          rec(t, { type: 'event_msg', payload: { type: 'item_completed', thread_id: t.id, turn_id: turnId, started_at_ms: at, completed_at_ms: at + 5, item: { type: 'CommandExecution', id: 'exec-fake-1', command: 'npm test', cwd: t.cwd, exit_code: 0, status: 'completed', parsed_cmd: [] } } });
          note('item/completed', { threadId: t.id, turnId, item: Object.assign({}, item, { status: 'completed', exitCode: 0 }) });
        }
        const answer = 'Daemon echo: ' + text.slice(0, 40);
        rec(t, { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] } });
        rec(t, { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: answer } });
        note('item/completed', { threadId: t.id, item: { type: 'agentMessage', text: answer } });
        note('turn/completed', { threadId: t.id, turn: { id: turnId, status: 'completed' } });
      };
      t.turn.timer = setTimeout(finish, text.includes('SLOW') ? 5000 : 300);
      return;
    }
    if (m.method === 'turn/interrupt') {
      const t = threads.get((m.params || {}).threadId);
      reply(m.id, {});
      if (t && t.turn && !t.turn.done) {
        clearTimeout(t.turn.timer);
        t.turn.done = true;
        rec(t, { type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } });
        note('turn/completed', { threadId: t.id, turn: { id: t.turn.id, status: 'interrupted' } });
      }
      return;
    }
    if (m.id !== undefined) frame({ id: m.id, error: { code: -32601, message: 'not in the fake' } });
  }
  process.stdin.on('data', (d) => {
    if (!upgraded) {
      head = Buffer.concat([head, d]);
      const i = head.indexOf('\r\n\r\n');
      if (i < 0) return;
      const request = head.subarray(0, i).toString('latin1');
      const key = (/sec-websocket-key:\s*(\S+)/i.exec(request) || [])[1] || '';
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      process.stdout.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ' + accept + '\r\n\r\n');
      upgraded = true;
      d = head.subarray(i + 4);
      if (!d.length) return;
    }
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 0x0f;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len).map((b, k) => b ^ mask[k & 3]));
      buf = buf.subarray(off + 4 + len);
      if (op === 0x8) process.exit(0);
      if (op === 0x1) { let m; try { m = JSON.parse(payload.toString('utf8')); } catch (e) { continue; } onMessage(m); }
    }
  });
  process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
}
`;
