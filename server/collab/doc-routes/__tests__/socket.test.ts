import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { CollabOp } from '../../../../shared/collab/ipc.js';
import { DOC_CLOSE, DOC_FRAME, DOC_SOCKET_APPROVAL, DOC_SOCKET_PROTOCOL, frameBytes, readFrame } from '../../../../shared/collab/doc-live.js';
import { docSockets, EditorSession, type DocLiveEngine, type DocSocketDeps } from '../socket.js';

/**
 * The live document socket's boundaries (package 4E), with a stand-in for the engine's document ops (no engine, no
 * libp2p): who may open it (the protocol and this start's approval token; the module off), what the remote door may do
 * (read and pass a cursor, never change the text), and the bounds that keep a fast, slow or broken page from growing the
 * service's or the engine's memory, each closing the socket and the engine's editor.
 *
 * Caps: one HTTP server per test on 127.0.0.1, closed in afterEach with every socket ended; every wait bounded.
 */

const TOKEN = 'b'.repeat(48);
const SP = `sp_${'0'.repeat(32)}`, DOC = `doc_${'1'.repeat(32)}`;
const servers: http.Server[] = [];
const clients: WebSocket[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.terminate();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); })));
});

/** A stand-in engine: answers the editor ops in memory, records each, and can be made slow. */
function standIn(o: { pushDelayMs?: number; openCode?: string } = {}) {
  const asked: Array<{ op: string; body: Record<string, unknown> }> = [];
  const engine: DocLiveEngine = {
    request: async (op: CollabOp, body: unknown) => {
      asked.push({ op, body: body as Record<string, unknown> });
      switch (op) {
        case 'doc.open': return (o.openCode ? { ok: false, code: o.openCode, message: 'No.' } : { ok: true, editorId: `ed_${'a'.repeat(32)}`, epoch: 1, clientId: 77, parts: 1, stateBytes: 2, sync: 'accepted' }) as never;
        case 'doc.read': return { ok: true, part: 0, parts: 1, data: 'AAA' } as never;
        case 'doc.push': if (o.pushDelayMs) await new Promise((r) => setTimeout(r, o.pushDelayMs)); return { ok: true, status: 'applied', code: null } as never;
        case 'doc.pull': return { ok: true, update: null, tooLarge: false, epoch: 1, clientId: 77, sync: 'accepted', awareness: [] } as never;
        case 'doc.close': return { ok: true, closed: true } as never;
        default: throw new Error(`not stood in: ${op}`);
      }
    },
    listen: () => () => undefined,
  };
  return { engine, asked };
}

async function serve(deps: Partial<DocSocketDeps> & Pick<DocSocketDeps, 'engine'>, door = false) {
  const sockets = docSockets({ approvalToken: () => TOKEN, stopping: () => false, ...deps });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    const refuse = (code: number) => { socket.write(`HTTP/1.1 ${code} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroy(); };
    const target = sockets.targetOf(req.url);
    if (!target) return refuse(404);
    sockets.upgrade(req, socket, head, target, door ? { deviceId: '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo' } : {}, refuse);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { sockets, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/collab/projects/${SP}/docs/${DOC}/live` };
}

/** Opens a socket; resolves with its frames as they come, or the refused status. */
function connect(url: string, protocols: string[]) {
  const frames: Array<{ kind: number; json?: unknown }> = [];
  const ws = new WebSocket(url, protocols);
  clients.push(ws);
  ws.binaryType = 'nodebuffer';
  ws.on('message', (d: Buffer) => { const f = readFrame(new Uint8Array(d), true); if (f) frames.push({ kind: f.kind, json: f.json }); });
  const opened = new Promise<number>((resolve) => { ws.on('open', () => resolve(101)); ws.on('unexpected-response', (_q, res) => resolve(res.statusCode ?? 0)); ws.on('error', () => resolve(0)); });
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  return { ws, frames, opened, closed };
}
const until = async (test: () => boolean, ms: number, what: string) => { const end = Date.now() + ms; while (!test()) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 10)); } };
const ok = [DOC_SOCKET_PROTOCOL, `${DOC_SOCKET_APPROVAL}${TOKEN}`];

describe('the live document socket: who may open it', () => {
  it('needs the protocol and this start\'s approval token; with the module off it is not there', async () => {
    const { engine, asked } = standIn();
    const { url } = await serve({ engine: () => engine });
    expect(await connect(url, [DOC_SOCKET_PROTOCOL]).opened).toBe(400);
    expect(await connect(url, [`${DOC_SOCKET_APPROVAL}${TOKEN}`]).opened).toBe(400);
    expect(await connect(url, [DOC_SOCKET_PROTOCOL, `${DOC_SOCKET_APPROVAL}${'c'.repeat(48)}`]).opened).toBe(403);
    expect(asked).toEqual([]);
    const off = await serve({ engine: () => undefined });
    expect(await connect(off.url, ok).opened).toBe(404);
    const c = connect(url, ok);
    expect(await c.opened).toBe(101);
    expect(c.ws.protocol).toBe(DOC_SOCKET_PROTOCOL);
    await until(() => c.frames.some((f) => f.kind === DOC_FRAME.state), 3000, 'the state');
    expect(c.frames[0]).toMatchObject({ kind: DOC_FRAME.opened, json: { epoch: 1, clientId: 77, writable: true, door: false } });
  });

  it('an engine refusal closes with its words: a document that is not visible is gone, the same as one that does not exist', async () => {
    const { engine } = standIn({ openCode: 'not-found' });
    const { url } = await serve({ engine: () => engine });
    const c = connect(url, ok);
    expect(await c.closed).toBe(DOC_CLOSE.gone);
    expect(c.frames.at(-1)).toMatchObject({ kind: DOC_FRAME.closing, json: { code: 'not-found' } });
  });
});

describe('the live document socket: the remote door', () => {
  it('opens read-only: cursors pass, a change is refused and never reaches the engine', async () => {
    const { engine, asked } = standIn();
    const { url } = await serve({ engine: () => engine }, true);
    const c = connect(url, ok);
    await c.opened;
    await until(() => c.frames.some((f) => f.kind === DOC_FRAME.state), 3000, 'the state');
    expect(c.frames[0]).toMatchObject({ kind: DOC_FRAME.opened, json: { clientId: null, writable: false, door: true } });
    c.ws.send(frameBytes(DOC_FRAME.push, new Uint8Array([1, 2, 3])));
    c.ws.send(frameBytes(DOC_FRAME.aware, new TextEncoder().encode('{"v":1}')));
    await until(() => c.frames.some((f) => f.kind === DOC_FRAME.ack), 3000, 'the refusal');
    expect(c.frames.find((f) => f.kind === DOC_FRAME.ack)?.json).toEqual({ status: 'refused', code: 'read-only' });
    await until(() => asked.some((a) => a.op === 'doc.push'), 3000, 'the cursor sent');
    expect(asked.filter((a) => a.op === 'doc.push').every((a) => a.body.update === undefined && typeof a.body.awareness === 'string')).toBe(true);
  });
});

describe('the live document socket: bounds', () => {
  it('a page pushing faster than the engine takes is closed, and the engine\'s editor with it', async () => {
    const { engine, asked } = standIn({ pushDelayMs: 200 });
    const { url, sockets } = await serve({ engine: () => engine });
    const c = connect(url, ok);
    await c.opened;
    await until(() => c.frames.some((f) => f.kind === DOC_FRAME.state), 3000, 'the state');
    for (let i = 0; i < 40; i++) c.ws.send(frameBytes(DOC_FRAME.push, new Uint8Array([i + 1])));
    expect(await c.closed).toBe(1008);
    await until(() => asked.some((a) => a.op === 'doc.close'), 3000, 'the editor closed');
    // the engine was asked at most the one push in flight and what fit the queue, never more than the page sent before
    expect(asked.filter((a) => a.op === 'doc.push').length).toBeLessThanOrEqual(33);
    await until(() => sockets.open === 0, 3000, 'no session left');
  });

  it('a message larger than an update is refused by the socket itself; text messages and unknown kinds close it', async () => {
    const { engine } = standIn();
    const { url } = await serve({ engine: () => engine });
    const big = connect(url, ok);
    await big.opened;
    big.ws.send(frameBytes(DOC_FRAME.push, new Uint8Array(170 * 1024)));
    expect(await big.closed).toBe(1009);
    const text = connect(url, ok);
    await text.opened;
    text.ws.send('hello');
    expect(await text.closed).toBe(1003);
    const odd = connect(url, ok);
    await odd.opened;
    await until(() => odd.frames.some((f) => f.kind === DOC_FRAME.state), 3000, 'the state');
    odd.ws.send(frameBytes(99 as never, new Uint8Array([1])));
    expect(await odd.closed).toBe(1003);
  });

  it('a page that is not reading is closed once the service holds too much for it, and the engine\'s editor with it', async () => {
    const { engine, asked } = standIn();
    let buffered = 0;
    const sent: Uint8Array[] = [];
    let closedWith: number | null = null;
    const s = new EditorSession({ transport: { send: (b) => { sent.push(b); }, buffered: () => buffered, close: (code) => { closedWith = code; } }, engine, projectId: SP, docId: DOC, readOnly: false, limits: { maxBuffered: 1000 } });
    expect(await s.opened).toBe(true);
    buffered = 5000;
    s.receive(frameBytes(DOC_FRAME.pull, new Uint8Array([0])));
    await until(() => closedWith !== null, 3000, 'closed');
    expect(closedWith).toBe(DOC_CLOSE.tooLarge);
    await until(() => asked.some((a) => a.op === 'doc.close'), 3000, 'the editor closed');
    expect(s.isClosed).toBe(true);
  });
});
