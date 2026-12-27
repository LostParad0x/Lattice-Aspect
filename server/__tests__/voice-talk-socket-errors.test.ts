import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

/**
 * Voice talk's socket: an error on a socket it refused (2026-11-20, V4). The early refusals in bind() (the call ended while
 * the socket was being made, another socket already carries the call, the session would not take it) used to close the
 * socket and return before any 'error' listener was attached; a malformed or oversized frame from the peer during the
 * close handshake then raised an error nobody listened for, which would end the service. Here the WebSocket server is a
 * stand-in that hands bind() a stand-in socket (an EventEmitter, which throws an error emitted with no listener), so each
 * path is reached without a real connection. The real sockets are voice-talk-socket.test.ts's.
 */
const stand = vi.hoisted(() => ({ next: undefined as unknown }));
vi.mock('ws', () => ({
  WebSocketServer: class {
    clients = new Set();
    handleUpgrade(_req: unknown, _socket: unknown, _head: unknown, done: (ws: unknown) => void) { done(stand.next); }
    close() { /* nothing to close */ }
  },
}));
import { TALK_PAGE_PROTOCOL, TALK_SOCKET_PROTOCOL, talkSockets } from '../voice/talk/socket.js';
import type { TalkTransport } from '../voice/talk/session.js';

/** A socket whose close handshake is still running after close(): open to the peer's frames, and so to their errors. */
class StandInSocket extends EventEmitter {
  readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3;
  readyState = 1; bufferedAmount = 0;
  readonly sent: unknown[] = [];
  readonly closed: Array<[number, string]> = [];
  send(data: unknown) { this.sent.push(data); }
  close(code: number, reason: string) { this.closed.push([code, reason]); this.readyState = this.CLOSING; }
  ping() { /* the heartbeat's */ }
  terminate() { this.readyState = this.CLOSED; }
}

const request = { headers: { 'sec-websocket-protocol': `${TALK_SOCKET_PROTOCOL}, ${TALK_PAGE_PROTOCOL}pagepagepagepage01` } } as unknown as IncomingMessage;

/** Binds a stand-in socket to `session` through the handler's own upgrade, and returns it. */
function bound(session: { connect(t: TalkTransport): () => void; readonly isClosed: boolean }): StandInSocket {
  const ws = new StandInSocket();
  stand.next = ws;
  // the session as the socket asks of it (its isClosed read only by the socket, so a getter counts the socket's looks)
  const full = Object.assign(session, { acceptFrame: () => undefined, acceptText: () => undefined });
  const sockets = talkSockets({ voice: () => ({ talkSessionFor: () => full }), stopping: () => false });
  const refused: number[] = [];
  sockets.upgrade(request, {} as Duplex, Buffer.alloc(0), 'vc_0000000000000001', {}, (status) => refused.push(status));
  sockets.close();
  expect(refused).toEqual([]);
  return ws;
}

/** The peer sends a frame ws cannot read while the socket closes: an 'error' event. */
const badFrame = (ws: StandInSocket) => () => ws.emit('error', new RangeError('Invalid WebSocket frame: RSV1 must be clear'));

describe('the talk socket: an error on a refused socket', () => {
  it('the call ended while the socket was being made: closed, and a bad frame meanwhile throws nothing', () => {
    let looks = 0;
    // open when the upgrade looks, ended by the time bind() does
    const ws = bound({ connect: () => () => undefined, get isClosed() { return looks++ > 0; } });
    expect(ws.closed).toEqual([[1000, 'The call ended.']]);
    expect(ws.listenerCount('error')).toBeGreaterThan(0);
    expect(badFrame(ws)).not.toThrow();
  });

  it('another socket already carries the call: told busy and closed, and a bad frame meanwhile throws nothing', () => {
    const ws = bound({ connect: () => { throw Object.assign(new Error('Another connection is already carrying this call.'), { code: 'CONFLICT' }); }, isClosed: false });
    expect(ws.closed).toEqual([[1008, 'busy']]);
    expect(JSON.parse(String(ws.sent[0]))).toMatchObject({ type: 'error', code: 'busy', fatal: true });
    expect(badFrame(ws)).not.toThrow();
  });

  it('the session would not take it: closed, and a bad frame meanwhile throws nothing', () => {
    const ws = bound({ connect: () => { throw new Error('no'); }, isClosed: false });
    expect(ws.closed).toEqual([[1011, 'The call could not take this connection.']]);
    expect(badFrame(ws)).not.toThrow();
  });

  it('a bound socket still unbinds from the session on an error', () => {
    const unbound: string[] = [];
    const ws = bound({ connect: () => () => { unbound.push('unbound'); }, isClosed: false });
    expect(ws.closed).toEqual([]);
    expect(badFrame(ws)).not.toThrow();
    expect(unbound).toEqual(['unbound']);
  });
});
