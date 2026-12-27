// Stand-in for the Shared projects engine (server/collab/engine/main.ts) in the supervisor's failure tests
// (server/__tests__/collab-engine.test.ts). It speaks the engine's IPC messages by hand (shared/collab/ipc.ts), opens no
// file or socket, exits when its channel closes, and ends itself after 20 seconds whatever happens, so a test that loses
// track of it cannot leave it running. Its first argument is what it does wrong:
//   normal              behaves (answers hello, heartbeats, stops when asked)
//   crash-after-ready   answers hello, then exits with code 1 a moment later
//   no-ready            never says it is ready
//   ignore-stop         answers stop but does not exit
//   no-heartbeat        answers hello but never sends a heartbeat
//   protocol            answers hello as another protocol (an engine of another build that does not check)
//   slow-stop           when asked to stop, goes quiet (no more heartbeats) and exits 0 only after 800 ms, as an engine
//                       closing a store might
//   events              behaves, and after hello sends binding events (package 2D's fix pass): 40 sync-state events, a
//                       floor-too-low, one sync-state that breaks its schema and one event of a name nobody declared
//   fault-rejection     installs the real engine's fault handlers (server/collab/engine/fatal.ts), answers hello, then
//                       leaves a rejection unhandled whose message holds a key-like run (Write after close, 2026-11-22)
import process from 'node:process';
import { clearInterval, setInterval, setTimeout } from 'node:timers';

const mode = process.argv[2] ?? 'normal';
const startedAt = Date.now();
const send = (message) => { if (process.connected) process.send(message); };

setTimeout(() => process.exit(9), 20_000);
process.on('disconnect', () => process.exit(2));

/** A run of 43 key-like characters inside the error's message, which neither the line nor the event may repeat. */
const FAKE_KEY = 'K'.repeat(43);
if (mode === 'fault-rejection') {
  // Node strips the types of the engine's own file as it loads it; it imports nothing at run time
  const { installFaultHandlers } = await import('../../collab/engine/fatal.ts');
  installFaultHandlers(process, {
    send: (event) => new Promise((resolve, reject) => {
      if (!process.connected) { reject(new Error('The channel is closed.')); return; }
      process.send(event, undefined, undefined, (error) => (error ? reject(error) : resolve()));
    }),
    write: (line) => { process.stderr.write(`${line}\n`); },
    exit: (code) => process.exit(code),
    code: 5,
  });
}

let beat;
process.on('message', (m) => {
  if (!m || m.kind !== 'request') return;
  const reply = (result) => send({ kind: 'reply', id: m.id, ok: true, result });
  if (m.op === 'hello') {
    reply({ protocol: mode === 'protocol' ? m.body.protocol + 1 : m.body.protocol, build: m.body.build, pid: process.pid, node: process.version, startedAt, services: [] });
    if (mode !== 'no-heartbeat') beat = setInterval(() => send({ kind: 'event', event: 'heartbeat', at: Date.now(), uptimeMs: Date.now() - startedAt, inFlight: 0 }), m.body.heartbeatMs);
    if (mode === 'crash-after-ready') setTimeout(() => process.exit(1), 40);
    if (mode === 'fault-rejection') setTimeout(() => { void Promise.reject(Object.assign(new Error(`The project store is closed. ${FAKE_KEY}`), { name: 'CollabStoreError', code: 'unknown-store' })); }, 40);
    if (mode === 'events') {
      const projectId = `sp_${'1'.repeat(32)}`;
      setTimeout(() => {
        for (let i = 0; i < 40; i++) send({ kind: 'event', event: 'sync-state', projectId, role: 'replica', state: i === 39 ? 'connected' : 'synchronising', joined: true, code: null });
        send({ kind: 'event', event: 'sync-state', projectId: 'not-a-project', role: 'replica', state: 'connected', joined: true, code: null });
        send({ kind: 'event', event: 'made-up', anything: true });
        send({ kind: 'event', event: 'floor-too-low', projectId, personId: `pid1_${'A'.repeat(43)}`, deviceId: `12D3KooW${'A'.repeat(44)}`, floor: 42, statement: { body: 'AAAA', signature: 'A'.repeat(86) } });
      }, 20);
    }
    return;
  }
  if (m.op === 'ping') { reply({ sentAt: m.body.sentAt, engineAt: Date.now() }); return; }
  if (m.op === 'stop') {
    reply({ stopping: true });
    if (mode === 'slow-stop') { clearInterval(beat); setTimeout(() => process.exit(0), 800); return; }
    if (mode !== 'ignore-stop') setTimeout(() => process.exit(0), 10);
    return;
  }
  send({ kind: 'reply', id: m.id, ok: false, error: { code: 'UNKNOWN_OP', message: 'The stand-in does not answer that.' } });
});

if (mode !== 'no-ready') send({ kind: 'event', event: 'ready', protocol: 1, build: 'source', pid: process.pid, at: Date.now() });
