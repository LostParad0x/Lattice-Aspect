import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { TALK_MIC, TALK_PROTOCOL, decodeTalkFrame, encodeTalkFrame, type TalkServerMessage } from '@shared/voice-talk';
import { TALK_SUBPROTOCOL, TalkTransport, talkSocketTarget, type TalkEvents, type TalkMediaDeps, type TalkSocketLike } from '../talk';

/**
 * Voice talk's page half (2026-11-17; package J), with no browser, microphone, socket or audio device: the two audio
 * worklets are the real files from client/public/voice, run against stand-in worklet globals, and the transport runs
 * against a stand-in socket, audio context and worklet nodes.
 */
beforeAll(() => {
  // node has timers but no window; the transport only needs its timers
  (globalThis as { window?: unknown }).window ??= globalThis;
});

// ---------------------------------------------------------------- the worklets

interface Port { posted: unknown[]; onmessage: ((e: { data: unknown }) => void) | null; postMessage(m: unknown): void }
interface Processor { port: Port; process(inputs: Float32Array[][], outputs?: Float32Array[][]): boolean }

function worklet(file: string, rate: number): Processor {
  const src = fs.readFileSync(path.resolve(__dirname, '../../../public/voice', file), 'utf8');
  let made: (new () => Processor) | undefined;
  class AudioWorkletProcessor {
    port: Port = { posted: [], onmessage: null, postMessage(m: unknown) { this.posted.push(m); } };
  }
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', src)(AudioWorkletProcessor, (_name: string, cls: new () => Processor) => { made = cls; }, rate);
  if (!made) throw new Error(`${file} registered no processor`);
  return new made();
}

const pcm = (n: number, v: number) => new Int16Array(n).fill(v).buffer;

describe('the microphone worklet', () => {
  it('resamples to 16 kHz and posts 20 ms frames of 16-bit PCM', () => {
    const mic = worklet('talk-mic.js', 48_000);
    for (let q = 0; q < 8; q++) mic.process([[new Float32Array(128).fill(0.5)]]);
    expect(mic.port.posted).toHaveLength(1);
    const frame = new Int16Array(mic.port.posted[0] as ArrayBuffer);
    expect(frame).toHaveLength(TALK_MIC.frameSamples);
    expect(frame.every((s) => Math.abs(s - 16383) <= 1)).toBe(true);
  });

  it('keeps 16 kHz from a 44.1 kHz context: one second makes fifty frames', () => {
    const mic = worklet('talk-mic.js', 44_100);
    // a second and two quanta: fifty frames whatever the rounding of 44100/16000
    for (let n = 0; n < 44_100 + 256; n += 128) mic.process([[new Float32Array(128).fill(-0.25)]]);
    expect(mic.port.posted.length).toBe(50);
    expect(new Int16Array(mic.port.posted[0] as ArrayBuffer)[0]).toBe(-8192);
  });

  it('posts nothing while no input is connected', () => {
    const mic = worklet('talk-mic.js', 48_000);
    expect(mic.process([[]])).toBe(true);
    expect(mic.port.posted).toEqual([]);
  });
});

describe('the speaker worklet', () => {
  const quantum = () => [[new Float32Array(128), new Float32Array(128)]];
  function run(player: Processor, quanta: number) {
    const left: number[] = [], right: number[] = [];
    for (let q = 0; q < quanta; q++) { const out = quantum(); player.process([], out); left.push(...out[0]![0]!); right.push(...out[0]![1]!); }
    return { left, right };
  }
  const send = (p: Processor, m: unknown) => p.port.onmessage?.({ data: m });

  it('plays chunks at two sample rates back to back, without a gap, and says when it has drained', () => {
    const player = worklet('talk-player.js', 48_000);
    // 10 ms at 24 kHz, then 10 ms at 48 kHz: 480 output samples each
    send(player, { type: 'chunk', seq: 0, rate: 24_000, pcm: pcm(240, 16384) });
    send(player, { type: 'chunk', seq: 1, rate: 48_000, pcm: pcm(480, -8192) });
    const { left, right } = run(player, 9);
    expect(left.slice(0, 479).every((s) => s === 0.5)).toBe(true);
    // the last sample of the first chunk leads into the first of the next
    expect(left[479]).toBe(0.125);
    expect(left.slice(480, 960).every((s) => s === -0.25)).toBe(true);
    expect(left.slice(960).every((s) => s === 0)).toBe(true);
    expect(right).toEqual(left);
    expect(player.port.posted).toEqual([{ type: 'started' }, { type: 'played', seq: 1, drained: true }]);
  });

  it('reports what was played about every 100 ms while it plays', () => {
    const player = worklet('talk-player.js', 48_000);
    for (let seq = 0; seq < 3; seq++) send(player, { type: 'chunk', seq, rate: 48_000, pcm: pcm(4800, 1000) });
    run(player, 120);
    expect(player.port.posted).toEqual([{ type: 'started' }, { type: 'played', seq: 0, drained: false }, { type: 'played', seq: 1, drained: false }, { type: 'played', seq: 2, drained: true }]);
  });

  it('drops queued audio at once on a cut, the chunk playing included, and plays what comes after', () => {
    const player = worklet('talk-player.js', 48_000);
    send(player, { type: 'chunk', seq: 5, rate: 44_100, pcm: pcm(44_100, 8000) });
    send(player, { type: 'chunk', seq: 6, rate: 44_100, pcm: pcm(44_100, 8000) });
    expect(run(player, 4).left.every((s) => s > 0)).toBe(true);
    send(player, { type: 'cut', fromSeq: 5 });
    expect(run(player, 2).left.every((s) => s === 0)).toBe(true);
    // nothing was played to its end, so nothing is reported played
    expect(player.port.posted).toEqual([{ type: 'started' }]);
    send(player, { type: 'chunk', seq: 7, rate: 24_000, pcm: pcm(240, -8000) });
    expect(run(player, 1).left[0]).toBeLessThan(0);
    expect(player.port.posted).toEqual([{ type: 'started' }, { type: 'started' }]);
  });

  it('keeps chunks before the cut point', () => {
    const player = worklet('talk-player.js', 48_000);
    send(player, { type: 'chunk', seq: 3, rate: 48_000, pcm: pcm(256, 8000) });
    send(player, { type: 'chunk', seq: 4, rate: 48_000, pcm: pcm(256, 8000) });
    run(player, 1);
    send(player, { type: 'cut', fromSeq: 4 });
    const { left } = run(player, 3);
    expect(left.slice(0, 127).every((s) => s > 0)).toBe(true);
    expect(left.slice(128).every((s) => s === 0)).toBe(true);
    expect(player.port.posted.at(-1)).toEqual({ type: 'played', seq: 3, drained: true });
  });
});

// ---------------------------------------------------------------- the transport

class FakeSocket implements TalkSocketLike {
  binaryType: BinaryType = 'blob';
  readyState = 0;
  protocol = '';
  bufferedAmount = 0;
  sent: Array<string | Uint8Array> = [];
  closedWith?: [number | undefined, string | undefined];
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  send(data: string | ArrayBufferLike | ArrayBufferView) { this.sent.push(typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer)); }
  close(code?: number, reason?: string) { this.closedWith = [code, reason]; this.readyState = 3; }
  // the service's side
  accept(protocol = TALK_SUBPROTOCOL) { this.readyState = 1; this.protocol = protocol; this.onopen?.({} as Event); }
  say(m: TalkServerMessage | string) { this.onmessage?.({ data: typeof m === 'string' ? m : JSON.stringify(m) } as MessageEvent); }
  speak(seq: number, rate: number, samples: number) { this.onmessage?.({ data: encodeTalkFrame({ kind: 'speech', rate, seq, pcm: new Uint8Array(pcm(samples, 1200)) }).buffer } as MessageEvent); }
  drop(code: number, reason = '') { this.readyState = 3; this.onclose?.({ code, reason } as CloseEvent); }
  json() { return this.sent.filter((s): s is string => typeof s === 'string').map((s) => JSON.parse(s) as Record<string, unknown>); }
  frames() { return this.sent.filter((s): s is Uint8Array => typeof s !== 'string').map((s) => decodeTalkFrame(s)!); }
}

function fakeAudio() {
  const log: string[] = [];
  const track = { enabled: true, readyState: 'live', label: 'Desk mic', stop: () => log.push('track stopped') };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
  const node = (name: string) => ({ connect: (to: { name?: string }) => log.push(`${name} -> ${to?.name ?? 'destination'}`), name });
  const ports: Record<string, { posted: Array<{ m: unknown; transfer?: unknown[] }>; onmessage: ((e: { data: unknown }) => void) | null }> = {};
  const ctx = {
    destination: { name: 'destination' },
    audioWorklet: { addModule: async (url: string) => { log.push(`module ${url}`); } },
    createMediaStreamSource: () => node('source'),
    createGain: () => ({ ...node('gain'), gain: { value: 1 } }),
    createAnalyser: () => ({ ...node('analyser'), fftSize: 0, getByteTimeDomainData: (d: Uint8Array) => d.fill(128) }),
    resume: async () => { log.push('resumed'); },
    close: async () => { log.push('context closed'); },
  };
  const constraints: MediaStreamConstraints[] = [];
  const sockets: Array<{ socket: FakeSocket; url: string; protocols: string[] }> = [];
  const media: TalkMediaDeps = {
    getUserMedia: async (c) => { constraints.push(c); return stream; },
    createAudioContext: () => ctx as unknown as AudioContext,
    createNode: (_ctx, name, options) => {
      const port = { posted: [] as Array<{ m: unknown; transfer?: unknown[] }>, onmessage: null as ((e: { data: unknown }) => void) | null, postMessage(m: unknown, transfer?: unknown[]) { this.posted.push({ m, ...(transfer ? { transfer } : {}) }); } };
      ports[name] = port;
      log.push(`node ${name}${options ? ` ${JSON.stringify(options)}` : ''}`);
      return { ...node(name), port } as unknown as AudioWorkletNode;
    },
    openSocket: (t) => { const socket = new FakeSocket(); sockets.push({ socket, ...t }); return socket; },
    workletUrl: (file) => `http://127.0.0.1:4871/voice/${file}`,
  };
  return { media, log, track, constraints, ports, sockets, mic: (samples = 320) => ports['talk-mic']!.onmessage?.({ data: pcm(samples, 100) }) };
}

const CALL = 'vc_0123456789abcdef';
const ready: TalkServerMessage = { type: 'ready', protocol: TALK_PROTOCOL, callId: CALL, mic: { rate: 16_000, frameSamples: 320 } };

async function opened(on: TalkEvents = {}) {
  const a = fakeAudio();
  const t = new TalkTransport(on, a.media);
  await t.open('mic-2');
  t.connect(talkSocketTarget(CALL, 'a1b2c3d4e5f60718293a4b5c', 'http://127.0.0.1:4871/'), CALL);
  const s = a.sockets[0]!.socket;
  return { ...a, t, s };
}

describe('the talk socket address', () => {
  it('is the call\'s own path on the page\'s origin, with the page identity as a subprotocol', () => {
    expect(talkSocketTarget(CALL, 'a1b2c3d4e5f60718293a4b5c', 'http://127.0.0.1:4871/w/x')).toEqual({ url: `ws://127.0.0.1:4871/api/voice/calls/${CALL}/talk`, protocols: ['aos-voice-talk.1', 'aos-voice-page.a1b2c3d4e5f60718293a4b5c'] });
    expect(talkSocketTarget(CALL, 'p'.repeat(24), 'https://desk.example.ts.net/').url).toBe(`wss://desk.example.ts.net/api/voice/calls/${CALL}/talk`);
  });
});

describe('the talk transport', () => {
  it('opens the microphone with its clean-up on, loads both worklets, and says hello once the socket opens', async () => {
    const { t, s, log, constraints, sockets } = await opened();
    expect(constraints[0]).toEqual({ audio: { deviceId: { exact: 'mic-2' }, echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }, video: false });
    expect(t.micLabel).toBe('Desk mic');
    expect(log).toContain('module http://127.0.0.1:4871/voice/talk-mic.js');
    expect(log).toContain('module http://127.0.0.1:4871/voice/talk-player.js');
    // the microphone reaches the speakers only through a silent gain
    expect(log).toEqual(expect.arrayContaining(['source -> talk-mic', 'talk-mic -> gain', 'gain -> destination', 'talk-player -> destination', 'resumed']));
    expect(sockets[0]!.protocols).toEqual(['aos-voice-talk.1', 'aos-voice-page.a1b2c3d4e5f60718293a4b5c']);
    expect(s.binaryType).toBe('arraybuffer');
    expect(s.sent).toEqual([]);
    s.accept();
    expect(s.json()).toEqual([{ type: 'hello', protocol: TALK_PROTOCOL, callId: CALL, mic: { rate: 16_000, frameSamples: 320 } }]);
    t.close();
  });

  it('streams microphone frames only after ready, numbered from 0', async () => {
    const seen: string[] = [];
    const { t, s, mic } = await opened({ ready: () => seen.push('ready') });
    s.accept();
    mic();
    expect(s.frames()).toEqual([]);
    s.say(ready);
    expect(seen).toEqual(['ready']);
    mic();
    mic();
    const frames = s.frames();
    expect(frames.map((f) => [f.kind, f.rate, f.seq, f.pcm.byteLength])).toEqual([['mic', 16_000, 0, 640], ['mic', 16_000, 1, 640]]);
    // a slow connection drops frames rather than queueing them
    s.bufferedAmount = 2 << 20;
    mic();
    expect(s.frames()).toHaveLength(2);
    t.close();
  });

  it('refuses a ready for another call, and a socket that speaks another protocol', async () => {
    const failed: string[] = [];
    const a = await opened({ failed: (w) => failed.push(w) });
    a.s.accept();
    a.s.say({ ...ready, callId: 'vc_ffffffffffffffff' });
    a.mic();
    expect(a.s.frames()).toEqual([]);
    expect(failed[0]).toMatch(/another call/);
    a.t.close();
    const b = await opened({ failed: (w) => failed.push(w) });
    b.s.accept('something-else');
    expect(b.s.json()).toEqual([]);
    expect(failed[1]).toMatch(/another protocol/);
    b.t.close();
  });

  it('hands speech at two sample rates to the player, each with its own rate and sequence, and reports what was played', async () => {
    const sounding: number[] = [];
    const { t, s, ports } = await opened({ sounding: () => sounding.push(1) });
    s.accept();
    s.say(ready);
    s.speak(0, 44_100, 882);
    s.speak(1, 24_000, 480);
    // a frame this version does not know, and a microphone frame sent down, are ignored
    s.onmessage?.({ data: new Uint8Array([9, 9, 9]).buffer } as MessageEvent);
    s.onmessage?.({ data: encodeTalkFrame({ kind: 'mic', rate: 16_000, seq: 9, pcm: new Uint8Array(4) }).buffer } as MessageEvent);
    const chunks = ports['talk-player']!.posted.map((p) => p.m as { type: string; seq: number; rate: number; pcm: ArrayBuffer });
    expect(chunks.map((c) => [c.type, c.seq, c.rate, c.pcm.byteLength])).toEqual([['chunk', 0, 44_100, 1764], ['chunk', 1, 24_000, 960]]);
    expect(new Int16Array(chunks[1]!.pcm)[0]).toBe(1200);
    // the samples are handed over, not shared
    expect(ports['talk-player']!.posted[0]!.transfer).toEqual([chunks[0]!.pcm]);
    ports['talk-player']!.onmessage?.({ data: { type: 'started' } });
    ports['talk-player']!.onmessage?.({ data: { type: 'played', seq: 1, drained: true } });
    expect(sounding).toEqual([1]);
    expect(s.json().slice(1)).toEqual([{ type: 'played', seq: 1, drained: true }]);
    t.close();
  });

  it('passes a cut to the player at once', async () => {
    const cuts: string[] = [];
    const { t, s, ports } = await opened({ cut: (from, why) => cuts.push(`${from} ${why}`) });
    s.accept();
    s.say(ready);
    s.speak(4, 44_100, 441);
    s.say({ type: 'cut', fromSeq: 4, reason: 'barge-in' });
    expect(ports['talk-player']!.posted.at(-1)!.m).toEqual({ type: 'cut', fromSeq: 4 });
    expect(cuts).toEqual(['4 barge-in']);
    t.close();
  });

  it('hands the service\'s messages to the store and ignores anything malformed', async () => {
    const seen: unknown[] = [];
    const { t, s } = await opened({
      state: (st, muted, reason) => seen.push(['state', st, muted, reason]),
      transcript: (line, final, cut) => seen.push(['line', line.id, line.text, final, cut]),
      delivery: (id, text, applied) => seen.push(['delivery', id, text, applied]),
      error: (code, message, fatal) => seen.push(['error', code, message, fatal]),
    });
    s.accept();
    s.say(ready);
    s.say({ type: 'state', state: 'thinking', muted: false });
    s.say({ type: 'transcript', line: { id: 't3', speaker: 'assistant', text: 'On it', startMs: 10, endMs: 20 }, final: false });
    s.say({ type: 'transcript', line: { id: 't3', speaker: 'assistant', text: 'On it, three tasks', startMs: 10, endMs: 40 }, final: true, cut: true });
    s.say({ type: 'delivery', lineId: 't3', text: 'brisk, warm', applied: false });
    s.say({ type: 'error', code: 'speech', message: 'The speech server is not answering.', fatal: false });
    s.say('not json');
    s.say(JSON.stringify({ type: 'state', state: 'dancing', muted: false }));
    s.say(JSON.stringify({ type: 'transcript', line: { id: 't4', speaker: 'you', text: 'x', startMs: 0, endMs: 0, extra: 1 }, final: true }));
    expect(seen).toEqual([
      ['state', 'thinking', false, undefined],
      ['line', 't3', 'On it', false, false],
      ['line', 't3', 'On it, three tasks', true, true],
      ['delivery', 't3', 'brisk, warm', false],
      ['error', 'speech', 'The speech server is not answering.', false],
    ]);
    t.close();
  });

  it('mute stops the track and the frames; unmute brings both back', async () => {
    const { t, s, track, mic } = await opened();
    s.accept();
    s.say(ready);
    t.setMuted(true);
    expect(track.enabled).toBe(false);
    mic();
    expect(s.frames()).toEqual([]);
    t.setMuted(false);
    expect(track.enabled).toBe(true);
    mic();
    expect(s.frames().map((f) => f.seq)).toEqual([0]);
    t.close();
  });

  it('close stops the microphone, the audio and the socket, and says nothing after', async () => {
    const seen: string[] = [];
    const { t, s, log, mic } = await opened({ closed: (w) => seen.push(`closed ${w}`), level: (l) => seen.push(`level ${l}`), state: (st) => seen.push(st) });
    s.accept();
    s.say(ready);
    seen.length = 0;
    t.close();
    expect(log).toContain('track stopped');
    expect(log).toContain('context closed');
    expect(s.closedWith).toEqual([1000, 'ended']);
    s.drop(1000);
    s.say({ type: 'state', state: 'speaking', muted: false });
    mic();
    expect(s.frames()).toEqual([]);
    expect(seen).toEqual(['level 0']);
  });

  it('says when the socket closes unasked, but not after the service ended the call', async () => {
    const seen: string[] = [];
    const a = await opened({ closed: (w) => seen.push(w) });
    a.s.accept();
    a.s.drop(1006);
    expect(seen).toEqual(['The voice socket closed (1006).']);
    a.t.close();
    const b = await opened({ closed: (w) => seen.push(w) });
    b.s.accept();
    b.s.say({ type: 'state', state: 'closed', muted: false, reason: 'ended' });
    b.s.drop(1000);
    const c = await opened({ closed: (w) => seen.push(w) });
    c.s.accept();
    c.s.say({ type: 'error', code: 'brain', message: 'The brain refused to start.', fatal: true });
    c.s.drop(1011, 'brain');
    expect(seen).toHaveLength(1);
    b.t.close();
    c.t.close();
  });
});
