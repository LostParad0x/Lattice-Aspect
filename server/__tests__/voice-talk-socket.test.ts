import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: async () => ({ state: 'gone' }) }));
import { WebSocket } from 'ws';
import { createContext, type AppContext } from '../app.js';
import { coded } from '../lib/http.js';
import { readPageKey } from '../lib/page-key.js';
import { DEVICE_COOKIE } from '../remote/devices.js';
import type { Viewer } from '../voice/call.js';
import type { Ears, EarsOptions, EarsState } from '../voice/talk/ears.js';
import type { TalkTransport } from '../voice/talk/session.js';
import { TALK_PAGE_PROTOCOL, TALK_SOCKET_LIMITS, TALK_SOCKET_PROTOCOL, talkSockets, type TalkAdmission, type TalkSocketDeps } from '../voice/talk/socket.js';
import type { BrainAskHandlers, BrainStartOptions, SpeechChunk, SpeechEngine, SpeechRequest, SpeechResult, VoiceBrain } from '../voice/talk/types.js';
import { TALK_MIC, TALK_PROTOCOL, decodeTalkFrame, encodeTalkFrame, talkServerMessageSchema, type TalkServerMessage } from '../../shared/voice-talk.js';
import type { ModuleId } from '../../shared/modules.js';
import { testApp, waitFor } from './helpers.js';

/**
 * Voice talk's audio socket (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package H) over real loopback WebSockets on ports
 * the tests pick. Two layers: the socket's own handler (server/voice/talk/socket.ts) against a stand-in session, for its
 * refusals, the exchange, busy, the limits and closing; and the service's upgrade router (server/start.ts) on a whole
 * started service with a real voice service and talk session whose parts are stand-ins (no CLI, model or speech server),
 * for the same admission as the terminal socket on this PC and through the remote door, a whole exchange, the call's end,
 * a revoked device, the module switch, and the terminal socket as before. Nothing reaches a provider or Tailscale.
 */

const PAGE = 'pagepagepagepage01';
const OTHER_PAGE = 'otherpageotherpage';
const CALL = 'vc_0123456789abcdef';
const protocols = (page = PAGE) => [TALK_SOCKET_PROTOCOL, `${TALK_PAGE_PROTOCOL}${page}`];
const hello = (callId: string) => JSON.stringify({ type: 'hello', protocol: TALK_PROTOCOL, callId, mic: TALK_MIC });
const micFrame = (seq: number, samples = TALK_MIC.frameSamples) => Buffer.from(encodeTalkFrame({ kind: 'mic', rate: TALK_MIC.rate, seq, pcm: new Uint8Array(samples * 2) }));

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

const free = async () => {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
};

/** A raw upgrade request: the status it was answered with (101 when it was taken), -1 when nothing listened. */
const upgrade = (port: number, path: string, headers: Record<string, string>) =>
  new Promise<number>((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode ?? 101); });
    req.on('error', () => resolve(-1));
    req.end();
  });

/** A client socket that records what came, and waits for its opening and its closing. */
function client(url: string, opts: { protocols?: string[]; origin?: string; headers?: Record<string, string> } = {}) {
  const ws = new WebSocket(url, opts.protocols ?? protocols(), { origin: opts.origin, headers: opts.headers });
  const messages: TalkServerMessage[] = [], frames: Array<{ seq: number; rate: number; kind: string }> = [];
  let closed: { code: number; reason: string } | undefined;
  ws.on('message', (data, isBinary) => {
    if (isBinary) { const f = decodeTalkFrame(new Uint8Array(data as Buffer)); if (f) frames.push({ seq: f.seq, rate: f.rate, kind: f.kind }); return; }
    messages.push(talkServerMessageSchema.parse(JSON.parse(String(data))) as TalkServerMessage);
  });
  const done = new Promise<{ code: number; reason: string }>((resolve) => ws.on('close', (code, reason) => { closed = { code, reason: String(reason) }; resolve(closed); }));
  ws.on('error', () => undefined);
  const opened = new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('unexpected-response', (_req, res) => reject(new Error(`refused ${res.statusCode}`))); ws.once('error', reject); });
  cleanup.push(() => { if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.terminate(); });
  const of = <K extends TalkServerMessage['type']>(type: K) => messages.filter((m): m is Extract<TalkServerMessage, { type: K }> => m.type === type);
  return { ws, messages, frames, opened, done, of, closed: () => closed };
}

// ---------------------------------------------------------------- the handler alone, against a stand-in session

class StandInSession {
  isClosed = false; transport?: TalkTransport & { end?(): void }; unbound = 0;
  readonly texts: string[] = []; readonly frames: Uint8Array[] = [];
  connect(t: TalkTransport) {
    if (this.transport) throw coded('Another connection is already carrying this call.', 'CONFLICT');
    this.transport = t;
    return () => { if (this.transport === t) { this.transport = undefined; this.unbound += 1; } };
  }
  acceptFrame(bytes: Uint8Array) { this.frames.push(Uint8Array.from(bytes)); }
  acceptText(text: string) {
    this.texts.push(text);
    const m = JSON.parse(text) as { type: string; callId?: string };
    if (m.type === 'hello') this.transport?.send({ type: 'ready', protocol: TALK_PROTOCOL, callId: m.callId!, mic: TALK_MIC });
  }
}

async function handler(o: { admitted?: TalkAdmission; voiceOff?: boolean; limits?: TalkSocketDeps['limits']; now?: () => number } = {}) {
  const session = new StandInSession();
  const lookups: Array<[string, Viewer]> = [];
  const owner: Viewer = { door: !!o.admitted?.deviceId, ...(o.admitted?.deviceId ? { deviceId: o.admitted.deviceId } : {}), pageId: PAGE };
  const state = { voiceOff: o.voiceOff ?? false, stopping: false, ended: false };
  const voice = {
    talkSessionFor(callId: string, viewer: Viewer) {
      lookups.push([callId, viewer]);
      if (callId !== CALL) throw coded('Call not found.', 'NOT_FOUND');
      if (viewer.door !== owner.door || viewer.deviceId !== owner.deviceId || viewer.pageId !== owner.pageId) throw coded('Only the page that started this call can do that.', 'FORBIDDEN');
      if (state.ended) throw coded('The call has ended.', 'GONE');
      return session;
    },
  };
  const talk = talkSockets({ voice: () => (state.voiceOff ? undefined : voice), stopping: () => state.stopping, ...(o.limits ? { limits: o.limits } : {}), ...(o.now ? { now: o.now } : {}) });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    const refuse = (status: number) => { socket.write(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroy(); };
    const callId = talk.callOf(req.url);
    if (!callId) return refuse(404);
    talk.upgrade(req, socket, head, callId, o.admitted ?? {}, refuse);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  cleanup.push(() => new Promise<void>((r) => { talk.close(); server.close(() => r()); server.closeAllConnections(); }));
  const url = (callId = CALL) => `ws://127.0.0.1:${port}/api/voice/calls/${callId}/talk`;
  const raw = (path: string, protocolHeader?: string) => upgrade(port, path, protocolHeader === undefined ? {} : { 'Sec-WebSocket-Protocol': protocolHeader });
  return { session, lookups, talk, state, port, url, raw };
}

describe('the talk socket\'s handler', () => {
  it('knows its address only, and refuses the module off, a closing service, missing or doubled subprotocols, another page, an unknown call and one that ended', async () => {
    const h = await handler();
    expect(h.talk.callOf(`/api/voice/calls/${CALL}/talk`)).toBe(CALL);
    expect(h.talk.callOf(`/api/voice/calls/${CALL}/talk?x=1`)).toBe(CALL);
    for (const other of ['/api/terminals/term_x/socket', `/api/voice/calls/${CALL}`, `/api/voice/calls/${CALL}/talk/x`, '/api/voice/calls/../talk']) expect(h.talk.callOf(other)).toBeUndefined();
    const path = `/api/voice/calls/${CALL}/talk`;
    const both = protocols().join(', ');
    // the page's two subprotocols are both needed, the page's exactly once and well formed
    expect(await h.raw(path)).toBe(400);
    expect(await h.raw(path, TALK_SOCKET_PROTOCOL)).toBe(400);
    expect(await h.raw(path, `${TALK_PAGE_PROTOCOL}${PAGE}`)).toBe(400);
    expect(await h.raw(path, `aos-voice-talk.2, ${TALK_PAGE_PROTOCOL}${PAGE}`)).toBe(400);
    expect(await h.raw(path, `${both}, ${TALK_PAGE_PROTOCOL}${OTHER_PAGE}`)).toBe(400);
    expect(await h.raw(path, `${TALK_SOCKET_PROTOCOL}, ${TALK_PAGE_PROTOCOL}short`)).toBe(400);
    expect(h.lookups).toEqual([]);
    // only the page that started the call; an unknown call; a call that ended
    expect(await h.raw(path, protocols(OTHER_PAGE).join(', '))).toBe(403);
    expect(await h.raw('/api/voice/calls/vc_ffffffffffffffff/talk', both)).toBe(404);
    expect(h.lookups.map(([id, v]) => [id, v])).toEqual([[CALL, { door: false, pageId: OTHER_PAGE }], ['vc_ffffffffffffffff', { door: false, pageId: PAGE }]]);
    h.state.ended = true;
    expect(await h.raw(path, both)).toBe(410);
    h.state.ended = false;
    h.session.isClosed = true;
    expect(await h.raw(path, both)).toBe(410);
    h.session.isClosed = false;
    // the Voice talk module off: refused as any module-off route, before any call is looked up
    h.state.voiceOff = true;
    const before = h.lookups.length;
    expect(await h.raw(path, both)).toBe(404);
    expect(h.lookups.length).toBe(before);
    h.state.voiceOff = false;
    h.state.stopping = true;
    expect(await h.raw(path, both)).toBe(503);
    h.state.stopping = false;
    expect(await h.raw(path, both)).toBe(101);
  });

  it('selects aos-voice-talk.1, carries hello and ready, microphone frames up and speech frames and messages down, and unbinds on close', async () => {
    const h = await handler();
    const c = client(h.url());
    await c.opened;
    expect(c.ws.protocol).toBe(TALK_SOCKET_PROTOCOL);
    expect(h.session.transport).toBeDefined();
    c.ws.send(hello(CALL));
    await waitFor(() => c.of('ready')[0]);
    expect(c.of('ready')).toEqual([{ type: 'ready', protocol: TALK_PROTOCOL, callId: CALL, mic: TALK_MIC }]);
    for (let i = 0; i < 5; i++) c.ws.send(micFrame(i));
    await waitFor(() => h.session.frames.length === 5 || undefined);
    expect(h.session.frames.map((f) => decodeTalkFrame(f)?.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(h.session.frames.every((f) => f.byteLength === 12 + TALK_MIC.frameSamples * 2)).toBe(true);
    h.session.transport!.frame(encodeTalkFrame({ kind: 'speech', rate: 44_100, seq: 7, pcm: new Uint8Array(882) }));
    h.session.transport!.send({ type: 'state', state: 'speaking', muted: false });
    await waitFor(() => (c.frames.length && c.of('state').length) || undefined);
    expect(c.frames).toEqual([{ seq: 7, rate: 44_100, kind: 'speech' }]);
    c.ws.send(JSON.stringify({ type: 'played', seq: 7, drained: true }));
    await waitFor(() => h.session.texts.length === 2 || undefined);
    c.ws.close(1000, 'ended');
    await c.done;
    await waitFor(() => h.session.unbound === 1 || undefined);
    expect(h.session.transport).toBeUndefined();
  });

  it('answers a second socket for the same call busy and closes it; the first carries on', async () => {
    const h = await handler();
    const first = client(h.url());
    await first.opened;
    first.ws.send(hello(CALL));
    await waitFor(() => first.of('ready')[0]);
    const second = client(h.url());
    await second.opened;
    expect(await second.done).toMatchObject({ code: 1008, reason: 'busy' });
    expect(second.messages).toEqual([{ type: 'error', code: 'busy', message: 'Another connection is already carrying this call.', fatal: true }]);
    first.ws.send(micFrame(1));
    await waitFor(() => h.session.frames.length === 1 || undefined);
    expect(first.closed()).toBeUndefined();
  });

  it('closes the socket when the call ends: on the session\'s last state, on its end, and refuses it once ended', async () => {
    const h = await handler();
    const a = client(h.url());
    await a.opened;
    a.ws.send(hello(CALL));
    await waitFor(() => a.of('ready')[0]);
    h.session.transport!.send({ type: 'state', state: 'closed', muted: false, reason: 'ended' });
    expect(await a.done).toMatchObject({ code: 1000, reason: 'The call ended.' });
    expect(a.of('state').at(-1)).toEqual({ type: 'state', state: 'closed', muted: false, reason: 'ended' });
    // a call that ends before the page said hello still closes its socket (the session's end)
    await waitFor(() => !h.session.transport || undefined);
    const b = client(h.url());
    await b.opened;
    h.session.isClosed = true;
    h.session.transport!.end!();
    expect(await b.done).toMatchObject({ code: 1000 });
    expect(await h.raw(`/api/voice/calls/${CALL}/talk`, protocols().join(', '))).toBe(410);
  });

  it('closes a revoked device\'s socket and leaves the others', async () => {
    const h = await handler({ admitted: { deviceId: 'dev_ipad' } });
    const c = client(h.url());
    await c.opened;
    expect(h.lookups[0]![1]).toEqual({ door: true, deviceId: 'dev_ipad', pageId: PAGE });
    h.talk.closeDevice('dev_other');
    await new Promise((r) => setTimeout(r, 50));
    expect(c.closed()).toBeUndefined();
    h.talk.closeDevice('dev_ipad');
    expect(await c.done).toMatchObject({ code: 1008, reason: 'This device was revoked.' });
  });

  it('holds the page to what 16 kHz audio needs: one large message, too many messages or too many bytes close the socket', async () => {
    expect(TALK_SOCKET_LIMITS.maxPayload).toBeGreaterThanOrEqual(12 + 1600 * 2);
    expect(TALK_SOCKET_LIMITS.maxPayload).toBeLessThan(8 * 1024);
    // a frame larger than 100 ms of microphone audio
    {
      const h = await handler();
      const c = client(h.url());
      await c.opened;
      c.ws.send(hello(CALL));
      await waitFor(() => c.of('ready')[0]);
      c.ws.send(micFrame(0, 4000));
      expect((await c.done).code).toBe(1009);
      expect(h.session.frames).toEqual([]);
    }
    // a steady call at the microphone's pace for ten seconds (on a stand-in clock) stays open; a burst past it does not
    {
      let t = 1_000_000;
      const h = await handler({ now: () => t });
      const c = client(h.url());
      await c.opened;
      c.ws.send(hello(CALL));
      await waitFor(() => c.of('ready')[0]);
      // each second's 50 frames and 10 played reports arrive together, on the clock's one reading for that second
      for (let second = 0; second < 10; second++) {
        for (let i = second * 50; i < (second + 1) * 50; i++) {
          c.ws.send(micFrame(i));
          if (i % 5 === 0) c.ws.send(JSON.stringify({ type: 'played', seq: i, drained: false }));
        }
        await waitFor(() => h.session.frames.length === (second + 1) * 50 || undefined);
        t += 1000;
      }
      expect(c.closed()).toBeUndefined();
      // the clock stops: the backlog allowance is used up and then the socket closes
      for (let i = 0; i < TALK_SOCKET_LIMITS.messageBurst + 5 && c.ws.readyState === c.ws.OPEN; i++) c.ws.send(micFrame(1000 + i));
      expect(await c.done).toMatchObject({ code: 1008, reason: 'The page sent more than a voice call carries.' });
      expect(h.session.frames.length).toBeLessThanOrEqual(500 + TALK_SOCKET_LIMITS.messageBurst);
    }
    // bytes: frames within the size limit, but more audio a second than a microphone sends
    {
      const t = 5_000_000;
      const h = await handler({ now: () => t });
      const c = client(h.url());
      await c.opened;
      c.ws.send(hello(CALL));
      await waitFor(() => c.of('ready')[0]);
      for (let i = 0; i < 40 && c.ws.readyState === c.ws.OPEN; i++) c.ws.send(micFrame(i, 1600));
      expect((await c.done).code).toBe(1008);
      expect(h.session.frames.length).toBeLessThan(40);
    }
  });

  it('closes every socket on its listener when it closes', async () => {
    const h = await handler();
    const c = client(h.url());
    await c.opened;
    h.talk.close('Remote access was turned off.');
    expect(await c.done).toMatchObject({ code: 1001, reason: 'Remote access was turned off.' });
  });
});

// ---------------------------------------------------------------- the service's router, on a started service

/** Ears that report what the test says was said, and keep the frames they were given. */
class ScriptedEars implements Ears {
  state: EarsState = 'idle'; speaking = false;
  readonly frames: Array<{ bytes: number; rate: number }> = [];
  constructor(readonly o: EarsOptions) {}
  async start() { this.state = 'listening'; }
  accept(pcm: Uint8Array | Int16Array, rate = 16_000) { if (this.state === 'listening') this.frames.push({ bytes: pcm.byteLength, rate }); }
  reset() { this.speaking = false; }
  async stop() { this.state = 'stopped'; this.speaking = false; }
  say(text: string) {
    this.speaking = true;
    this.o.events.speechStart(Date.now());
    this.speaking = false;
    const now = Date.now();
    this.o.events.speechEnd({ text, words: text.split(/\s+/).length, speechMs: 600, endedAt: now, heardAt: now, transcriptMs: 0, decodeMs: 0, startedAt: now - 600 });
  }
}

/** A brain that answers each request with one sentence. */
class ScriptedBrain implements VoiceBrain {
  async start(_o: BrainStartOptions): Promise<void> { /* ready at once */ }
  async ask(_text: string, on: BrainAskHandlers): Promise<{ text: string }> { on.text('The build passed.'); return { text: 'The build passed.' }; }
  async stop(): Promise<void> { /* nothing to stop */ }
}

/** A speech engine that answers each piece with 100 ms of steady sound at 24 kHz. */
class StandInEngine implements SpeechEngine {
  readonly id = 'openai-compatible' as const;
  readonly cues = 'inline' as const;
  async health() { return null; }
  async voices() { return []; }
  async speak(_req: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<SpeechResult> {
    if (signal.aborted) return { samples: 0, rate: 24_000, aborted: true };
    chunk(Buffer.alloc(2400 * 2, 1), 24_000);
    return { samples: 2400, rate: 24_000, aborted: false };
  }
}

async function service(o: { modulesOff?: ModuleId[]; door?: boolean } = {}) {
  const { startServer } = await import('../start.js');
  const t = testApp({ modulesOn: (['voice', 'voice-talk', 'remote'] as ModuleId[]).filter((m) => !o.modulesOff?.includes(m)), ...(o.modulesOff ? { modulesOff: o.modulesOff } : {}) });
  const config = { ...t.config, port: await free(), remotePort: await free() };
  const ears: ScriptedEars[] = [];
  let ctx!: AppContext;
  const svc = await startServer({
    config, seedReal: false, discoverVault: false,
    contextFactory: (c, opts) => (ctx = createContext(c, { ...opts, activityBackground: false, voice: { waits: { uiMs: 300 }, talk: { parts: { ears: (eo) => { const e = new ScriptedEars(eo); ears.push(e); return e; }, brain: () => new ScriptedBrain(), engine: () => new StandInEngine() }, inspect: async () => ({ state: 'gone' }) } } })),
  });
  cleanup.push(() => svc.stop());
  const local = { host: `127.0.0.1:${config.port}`, origin: `http://127.0.0.1:${config.port}` };
  const cookie = `aos-page-${config.port}=${readPageKey(config.dataDir)}`;
  const voice = ctx.voice;
  if (voice && !o.modulesOff?.includes('voice-talk')) {
    voice.updateSettings({ door: false }, { enabled: true, remoteDevices: true });
    voice.settings.updateTalk({ path: 'talk', speech: { engine: 'openai-compatible', openaiCompatible: { url: 'http://127.0.0.1:9', voice: 'stand-in' } } });
  }
  /** Starts a talk call for this viewer and waits for it to be live. */
  const begin = async (viewer: Viewer & { deviceName?: string }) => {
    const started = await voice!.start(viewer, { pageId: viewer.pageId!, path: 'talk' });
    const call = voice!.get(started.call.id);
    await waitFor(() => call.state === 'live' || (call.state !== 'starting' ? (() => { throw new Error(`the call did not become live: ${call.error}`); })() : undefined));
    return call;
  };
  return { ctx, config, local, cookie, ears, begin, voice: voice! };
}

describe('the service\'s upgrade router', () => {
  it('on this PC: the terminal socket\'s admission, a whole exchange with a real talk session, busy, the call\'s end, and the terminal socket as before', async () => {
    const s = await service();
    const call = await s.begin({ door: false, pageId: PAGE });
    const path = `/api/voice/calls/${call.id}/talk`;
    const page = { ...s.local, cookie: s.cookie, 'Sec-WebSocket-Protocol': protocols().join(', ') };
    // the same checks the terminal socket gets: Host, Origin, the page key; then the page that owns the call
    expect(await upgrade(s.config.port, path, { ...page, host: 'evil.example' })).toBe(403);
    expect(await upgrade(s.config.port, path, { ...page, origin: 'https://evil.example' })).toBe(403);
    expect(await upgrade(s.config.port, path, { ...page, cookie: '' })).toBe(403);
    expect(await upgrade(s.config.port, path, { ...page, cookie: `aos-page-${s.config.port}=not-the-key` })).toBe(403);
    expect(await upgrade(s.config.port, path, { ...page, 'Sec-WebSocket-Protocol': protocols(OTHER_PAGE).join(', ') })).toBe(403);
    expect(await upgrade(s.config.port, path, { ...page, 'Sec-WebSocket-Protocol': TALK_SOCKET_PROTOCOL })).toBe(400);
    expect(await upgrade(s.config.port, '/api/voice/calls/vc_ffffffffffffffff/talk', page)).toBe(404);
    expect(await upgrade(s.config.port, '/api/voice/calls/x/elsewhere', page)).toBe(404);

    // a whole exchange: hello, ready, the owner's frames to the ears, the brain's reply as speech frames to the page
    const c = client(`ws://127.0.0.1:${s.config.port}${path}`, { origin: s.local.origin, headers: { cookie: s.cookie } });
    await c.opened;
    expect(c.ws.protocol).toBe(TALK_SOCKET_PROTOCOL);
    c.ws.send(hello(call.id));
    await waitFor(() => c.of('ready')[0]);
    expect(c.of('ready')).toEqual([{ type: 'ready', protocol: TALK_PROTOCOL, callId: call.id, mic: TALK_MIC }]);
    await waitFor(() => c.of('state').at(-1)?.state === 'listening' || undefined);
    for (let i = 0; i < 10; i++) c.ws.send(micFrame(i));
    const ears = s.ears.at(-1)!;
    await waitFor(() => ears.frames.length === 10 || undefined);
    expect(ears.frames.every((f) => f.bytes === TALK_MIC.frameSamples * 2 && f.rate === TALK_MIC.rate)).toBe(true);
    ears.say('how did the build go');
    await waitFor(() => c.frames.length || undefined);
    expect(c.frames.every((f) => f.kind === 'speech' && f.rate === 24_000)).toBe(true);
    await waitFor(() => c.of('transcript').find((m) => m.line.speaker === 'assistant' && m.final));
    expect(c.of('transcript').find((m) => m.line.speaker === 'you')).toMatchObject({ line: { text: 'how did the build go' }, final: true });

    // a second socket for the same call, from the same page: busy, and the first carries on
    const second = client(`ws://127.0.0.1:${s.config.port}${path}`, { origin: s.local.origin, headers: { cookie: s.cookie } });
    await second.opened;
    expect(await second.done).toMatchObject({ code: 1008, reason: 'busy' });
    expect(c.closed()).toBeUndefined();

    // the terminal socket, exactly as before: refused without the page key, admitted with it (an unknown terminal says so)
    expect(await upgrade(s.config.port, '/api/terminals/term_x/socket', { ...s.local })).toBe(403);
    const term = new WebSocket(`ws://127.0.0.1:${s.config.port}/api/terminals/term_x/socket`, { origin: s.local.origin, headers: { cookie: s.cookie } });
    cleanup.push(() => term.terminate());
    const first = await new Promise<string>((resolve, reject) => { term.once('message', (d) => resolve(String(d))); term.once('error', reject); });
    expect(JSON.parse(first)).toMatchObject({ t: 'error' });
    expect(term.protocol).toBe('');
    term.close();

    // the call ends: its last state goes out and the socket closes; asked again, the call is gone
    await s.voice.endBy(call.id, { door: false, pageId: PAGE });
    expect(await c.done).toMatchObject({ code: 1000 });
    expect(c.of('state').at(-1)).toMatchObject({ state: 'closed', reason: 'ended' });
    expect(await upgrade(s.config.port, path, page)).toBe(410);
  }, 60_000);

  it('through the remote door: a paired device\'s call, its socket admitted by the door\'s checks, closed and its call ended when the device is revoked', async () => {
    const s = await service();
    const HOST = 'pc.example.ts.net', LOGIN = 'owner@example.com', ORIGIN = `https://${HOST}`;
    const serve = (cookie?: string) => ({ host: HOST, 'x-forwarded-host': HOST, 'x-forwarded-proto': 'https', 'x-forwarded-for': '100.64.0.7', 'tailscale-user-login': LOGIN, origin: ORIGIN, ...(cookie ? { cookie } : {}) });
    const send = (port: number, method: string, url: string, headers: Record<string, string>, body?: unknown) =>
      new Promise<{ status: number; json: any; cookie?: string }>((resolve, reject) => {
        const data = body === undefined ? undefined : JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) } : {}) } }, (res) => {
          let text = '';
          res.on('data', (d) => (text += d));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null, cookie: res.headers['set-cookie']?.[0]?.split(';')[0] }));
        });
        req.on('error', reject);
        req.end(data);
      });
    const pageHeaders = { ...s.local, cookie: s.cookie };
    const token = (await send(s.config.port, 'GET', '/api/page/approval', pageHeaders)).json.token as string;
    await send(s.config.port, 'POST', '/api/remote/switch', { ...pageHeaders, 'x-agentic-os-approval': token }, { enabled: true });
    await waitFor(() => s.ctx.remote?.listener.listening || undefined);
    const pairing = (await send(s.config.remotePort, 'POST', '/api/remote/pair', serve(), { name: 'iPad' })).json;
    await send(s.config.port, 'POST', `/api/remote/pairings/${pairing.pairingId}/approve`, { ...pageHeaders, 'x-agentic-os-approval': token });
    const claim = await send(s.config.remotePort, 'GET', `/api/remote/claim/${pairing.pairingId}`, { ...serve(), 'x-agentic-os-claim': pairing.claimSecret });
    const cookie = claim.cookie!;
    expect(cookie).toMatch(new RegExp(`^${DEVICE_COOKIE}=`));
    const device = claim.json.device as { id: string; name: string };

    const call = await s.begin({ door: true, deviceId: device.id, deviceName: device.name, pageId: PAGE });
    const path = `/api/voice/calls/${call.id}/talk`;
    const proto = { 'Sec-WebSocket-Protocol': protocols().join(', ') };
    // the door's checks: no device, a loopback origin, another login, the PC's page key; then the owning page
    expect(await upgrade(s.config.remotePort, path, { ...serve(), ...proto })).toBe(401);
    expect(await upgrade(s.config.remotePort, path, { ...serve(cookie), ...proto, origin: s.local.origin })).toBe(403);
    expect(await upgrade(s.config.remotePort, path, { ...serve(cookie), ...proto, 'tailscale-user-login': 'someone@github' })).toBe(403);
    expect(await upgrade(s.config.remotePort, path, { ...serve(cookie), 'Sec-WebSocket-Protocol': protocols(OTHER_PAGE).join(', ') })).toBe(403);
    // the device's call is not this PC's page's, and its cookie is no page key on this PC's listener
    expect(await upgrade(s.config.port, path, { ...pageHeaders, ...proto })).toBe(403);
    expect(await upgrade(s.config.port, path, { ...s.local, cookie, ...proto })).toBe(403);

    const c = client(`ws://127.0.0.1:${s.config.remotePort}${path}`, { origin: ORIGIN, headers: serve(cookie) });
    await c.opened;
    expect(c.ws.protocol).toBe(TALK_SOCKET_PROTOCOL);
    c.ws.send(hello(call.id));
    await waitFor(() => c.of('ready')[0]);
    c.ws.send(micFrame(0));
    await waitFor(() => s.ears.at(-1)!.frames.length === 1 || undefined);

    // revoked on the PC: the socket closes and the call ends, as a revoked device's
    s.ctx.remote!.revoke(device.id, { kind: 'user', name: 'test' });
    expect(await c.done).toMatchObject({ code: expect.any(Number) });
    expect([1000, 1008]).toContain(c.closed()!.code);
    await waitFor(() => (!call.active ? call : undefined));
    expect(call.closeReason).toBe('revoked');
  }, 60_000);

  it('with the Voice talk module off: refused as any module-off route, and the terminal socket still admitted', async () => {
    const s = await service({ modulesOff: ['voice-talk'] });
    const page = { ...s.local, cookie: s.cookie, 'Sec-WebSocket-Protocol': protocols().join(', ') };
    expect(await upgrade(s.config.port, `/api/voice/calls/${CALL}/talk`, page)).toBe(404);
    expect(await upgrade(s.config.port, `/api/voice/calls/${CALL}/talk`, { ...page, cookie: '' })).toBe(403);
    expect(await upgrade(s.config.port, '/api/terminals/term_x/socket', { ...s.local, cookie: s.cookie })).toBe(101);
  }, 60_000);
});
