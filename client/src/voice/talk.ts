import type { VoiceCloseReason, VoiceTranscriptLine } from '@shared/voice';
import { TALK_MIC, TALK_PROTOCOL, decodeTalkFrame, encodeTalkFrame, talkServerMessageSchema, type TalkClientMessage, type TalkCutReason, type TalkErrorCode, type TalkServerMessage, type TalkState } from '@shared/voice-talk';

/**
 * The page's half of a voice talk call (2026-11-17; qa/voice-proof/BUILD-PLAN.md package J), in the role CallPeer has for
 * GPT-Live: the microphone goes to the service as 16 kHz mono PCM frames on one WebSocket, and the speech the service
 * sends back is played as it comes. Two audio worklets do the sample work off the page's thread (client/public/voice/:
 * talk-mic.js resamples the microphone to 16 kHz in 20 ms frames; talk-player.js plays each chunk at its own rate, drops
 * queued audio at once on a cut and says what was played). This class only moves frames and messages between them and the
 * socket (shared/voice-talk.ts), and hands every message the service sends to the store; it decides nothing about the call.
 *
 * Mute stops the microphone track and the frames. Closing stops the microphone, the audio and the socket. Frames go only
 * after the service has answered hello with ready: before that the call is still being made ready.
 */

/** The socket's subprotocol for this protocol version; the service answers with it, or the page refuses the socket. */
export const TALK_SUBPROTOCOL = `aos-voice-talk.${TALK_PROTOCOL}`;
/** The second subprotocol entry carries this page's voice identity (PAGE_ID): a browser socket can carry no header. */
export const TALK_PAGE_PREFIX = 'aos-voice-page.';
/** Microphone frames are dropped, not queued, while this much is still unsent (about 30 s of audio): a slow door. */
export const TALK_MAX_BUFFERED = 1 << 20;

export interface TalkTarget {
  url: string;
  protocols: string[];
}

/**
 * Where a talk call's audio socket is and how the page says who it is: the one contract package H implements on the
 * service, for both listeners (this PC's and the remote door's).
 *
 * - The address is `/api/voice/calls/<callId>/talk` on the page's own origin, `ws:` on this PC and `wss:` through the
 *   door (its page policy names its wss:// host already, as for the terminal socket).
 * - The page key or the door's device cookie rides on the upgrade as the browser sends it for any same-origin request;
 *   the service admits the upgrade as it admits the terminal socket (host, Origin, page key or paired device).
 * - The page's voice identity (the same PAGE_ID the HTTP routes carry as x-agentic-os-voice-page) is the second
 *   subprotocol, `aos-voice-page.<PAGE_ID>`, beside `aos-voice-talk.<protocol>`. The service checks that this page owns
 *   the call, selects `aos-voice-talk.<protocol>` in its answer and refuses the upgrade otherwise.
 * - Once open the page sends `hello` (callId, protocol, the microphone format) and waits for `ready`.
 */
export function talkSocketTarget(callId: string, pageId: string, base: string = window.location.href): TalkTarget {
  const url = new URL(`/api/voice/calls/${encodeURIComponent(callId)}/talk`, base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return { url: url.href, protocols: [TALK_SUBPROTOCOL, `${TALK_PAGE_PREFIX}${pageId}`] };
}

/** The parts of a WebSocket the transport uses (a stand-in in tests). */
export interface TalkSocketLike {
  binaryType: BinaryType;
  readonly readyState: number;
  readonly protocol: string;
  readonly bufferedAmount?: number;
  onopen: ((e: Event) => void) | null;
  onmessage: ((e: MessageEvent) => void) | null;
  onclose: ((e: CloseEvent) => void) | null;
  onerror: ((e: Event) => void) | null;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export interface TalkMediaDeps {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  createAudioContext(): AudioContext;
  createNode(ctx: AudioContext, name: 'talk-mic' | 'talk-player', options?: AudioWorkletNodeOptions): AudioWorkletNode;
  openSocket(target: TalkTarget): TalkSocketLike;
  /** Where a worklet file is served: client/public/voice/, on the page's own origin. */
  workletUrl(file: 'talk-mic.js' | 'talk-player.js'): string;
}

export const browserTalkMedia: TalkMediaDeps = {
  getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
  createAudioContext: () => new AudioContext({ latencyHint: 'interactive' }),
  createNode: (ctx, name, options) => new AudioWorkletNode(ctx, name, options),
  openSocket: (t) => new WebSocket(t.url, t.protocols),
  workletUrl: (file) => new URL(`/voice/${file}`, window.location.href).href,
};

export interface TalkEvents {
  /** The service answered hello: audio flows. */
  ready?(): void;
  state?(state: TalkState, muted: boolean, reason?: VoiceCloseReason): void;
  transcript?(line: VoiceTranscriptLine, final: boolean, cut: boolean): void;
  delivery?(lineId: string, text: string, applied: boolean): void;
  /** Queued speech from fromSeq on was dropped and the speaker stopped. */
  cut?(fromSeq: number, reason: TalkCutReason): void;
  error?(code: TalkErrorCode, message: string, fatal: boolean): void;
  /** Speech began to play after silence (the reply latency's end). */
  sounding?(): void;
  /** The socket closed without the page closing it, and before the service said the call had ended. */
  closed?(why: string): void;
  failed?(why: string): void;
  level?(level: number): void;
  output?(level: number): void;
}

const OPEN = 1;

export class TalkTransport {
  micLabel = '';
  private socket?: TalkSocketLike;
  private ctx?: AudioContext;
  private mic?: MediaStream;
  private micNode?: AudioWorkletNode;
  private player?: AudioWorkletNode;
  private callId = '';
  private isReady = false;
  private muted = false;
  private closing = false;
  /** The service said the call is over (closed state or a fatal error): its socket closing is expected. */
  private over = false;
  private micSeq = 0;
  private meter?: number;

  constructor(private readonly on: TalkEvents, private readonly media: TalkMediaDeps = browserTalkMedia) {}

  get ready(): boolean { return this.isReady; }

  /**
   * The microphone and the audio graph, before the service is asked for a call: a refused microphone or a worklet that
   * will not load fails the start here, and nothing is started on the service.
   */
  async open(deviceId?: string): Promise<void> {
    this.mic = await this.media.getUserMedia({ audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }, video: false });
    this.micLabel = this.mic.getAudioTracks()[0]?.label ?? '';
    const ctx = this.media.createAudioContext();
    this.ctx = ctx;
    await ctx.audioWorklet.addModule(this.media.workletUrl('talk-mic.js'));
    await ctx.audioWorklet.addModule(this.media.workletUrl('talk-player.js'));
    const source = ctx.createMediaStreamSource(this.mic);
    const micNode = this.media.createNode(ctx, 'talk-mic');
    this.micNode = micNode;
    // a worklet runs only while something downstream pulls it: through a silent gain, so the owner never hears himself
    const sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(micNode);
    micNode.connect(sink);
    sink.connect(ctx.destination);
    micNode.port.onmessage = (e: MessageEvent) => this.micFrame(e.data as ArrayBuffer);
    const player = this.media.createNode(ctx, 'talk-player', { numberOfInputs: 0, outputChannelCount: [2] });
    this.player = player;
    player.connect(ctx.destination);
    player.port.onmessage = (e: MessageEvent) => this.fromPlayer(e.data as { type?: string; seq?: number; drained?: boolean });
    this.startMeters(ctx, source, player);
    await ctx.resume();
  }

  /** The socket for the call the service started; hello goes as soon as it opens. */
  connect(target: TalkTarget, callId: string): void {
    if (this.closing) return;
    this.callId = callId;
    const socket = this.media.openSocket(target);
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      if (socket.protocol && socket.protocol !== TALK_SUBPROTOCOL) return this.fail(`The voice service speaks another protocol (${socket.protocol.slice(0, 40)}). Reload the page.`);
      this.sendJson({ type: 'hello', protocol: TALK_PROTOCOL, callId, mic: { rate: TALK_MIC.rate, frameSamples: TALK_MIC.frameSamples } });
    };
    socket.onmessage = (e) => this.receive(e.data);
    socket.onerror = () => undefined; // a close always follows, and says more
    socket.onclose = (e) => {
      this.isReady = false;
      if (this.closing || this.over) return;
      this.on.closed?.(e.reason || `The voice socket closed (${e.code}).`);
    };
  }

  /** Muting stops the microphone track and the frames: nothing is captured or sent while muted. */
  setMuted(muted: boolean): void {
    this.muted = muted;
    for (const t of this.mic?.getAudioTracks() ?? []) t.enabled = !muted;
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.isReady = false;
    window.clearTimeout(this.meter);
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    this.mic = undefined;
    if (this.micNode) this.micNode.port.onmessage = null;
    if (this.player) this.player.port.onmessage = null;
    this.micNode = this.player = undefined;
    const socket = this.socket;
    this.socket = undefined;
    if (socket && socket.readyState <= OPEN) { try { socket.close(1000, 'ended'); } catch { /* already closing */ } }
    void this.ctx?.close().catch(() => undefined);
    this.ctx = undefined;
    this.on.level?.(0);
    this.on.output?.(0);
  }

  private fail(why: string): void {
    this.on.failed?.(why);
    this.over = true;
    try { this.socket?.close(1002, 'protocol'); } catch { /* already closing */ }
  }

  private sendJson(message: TalkClientMessage): void {
    const s = this.socket;
    if (!s || s.readyState !== OPEN) return;
    try { s.send(JSON.stringify(message)); } catch { /* the close that follows says why */ }
  }

  private micFrame(buffer: ArrayBuffer): void {
    const s = this.socket;
    if (!this.isReady || this.muted || this.closing || !s || s.readyState !== OPEN || !(buffer instanceof ArrayBuffer)) return;
    if ((s.bufferedAmount ?? 0) > TALK_MAX_BUFFERED) return;
    const frame = encodeTalkFrame({ kind: 'mic', rate: TALK_MIC.rate, seq: this.micSeq, pcm: new Uint8Array(buffer) });
    this.micSeq = (this.micSeq + 1) >>> 0;
    try { s.send(frame); } catch { /* the close that follows says why */ }
  }

  private fromPlayer(m: { type?: string; seq?: number; drained?: boolean }): void {
    if (m?.type === 'started') this.on.sounding?.();
    else if (m?.type === 'played' && typeof m.seq === 'number' && m.seq >= 0) this.sendJson({ type: 'played', seq: m.seq >>> 0, drained: m.drained === true });
  }

  private receive(data: unknown): void {
    if (this.closing) return;
    if (typeof data !== 'string') {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
      const frame = bytes ? decodeTalkFrame(bytes) : null;
      if (!frame || frame.kind !== 'speech' || !this.player) return;
      // a copy of exactly the samples, handed to the worklet rather than shared
      const pcm = frame.pcm.slice().buffer;
      this.player.port.postMessage({ type: 'chunk', seq: frame.seq, rate: frame.rate, pcm }, [pcm]);
      return;
    }
    let raw: unknown;
    try { raw = JSON.parse(data); } catch { return; }
    const parsed = talkServerMessageSchema.safeParse(raw);
    if (parsed.success) this.handle(parsed.data);
  }

  private handle(m: TalkServerMessage): void {
    switch (m.type) {
      case 'ready':
        if (m.callId !== this.callId || m.mic.rate !== TALK_MIC.rate) return this.fail('The voice service answered for another call or another microphone format. Reload the page.');
        this.isReady = true;
        this.on.ready?.();
        return;
      case 'state':
        if (m.state === 'closed') this.over = true;
        this.on.state?.(m.state, m.muted, m.reason);
        return;
      case 'transcript':
        this.on.transcript?.(m.line, m.final, m.cut === true);
        return;
      case 'delivery':
        this.on.delivery?.(m.lineId, m.text, m.applied);
        return;
      case 'cut':
        this.player?.port.postMessage({ type: 'cut', fromSeq: m.fromSeq });
        this.on.cut?.(m.fromSeq, m.reason);
        return;
      case 'error':
        if (m.fatal) this.over = true;
        this.on.error?.(m.code, m.message, m.fatal);
        return;
    }
  }

  /** Levels for the orb and the waveform, about every 80 ms: display only, never a decision. */
  private startMeters(ctx: AudioContext, source: AudioNode, player: AudioNode): void {
    try {
      const mic = ctx.createAnalyser(), out = ctx.createAnalyser();
      mic.fftSize = out.fftSize = 512;
      source.connect(mic);
      player.connect(out);
      const data = new Uint8Array(512);
      const tick = () => {
        const live = this.mic?.getAudioTracks().some((t) => t.enabled && t.readyState === 'live');
        this.on.level?.(live ? level(mic, data) : 0);
        this.on.output?.(level(out, data));
        this.meter = window.setTimeout(tick, 80);
      };
      tick();
    } catch {
      // no levels; the call itself is unaffected
    }
  }
}

/** Root-mean-square level of an analyser's current frame, scaled to 0..1 for display (as peer.ts measures GPT-Live). */
function level(analyser: AnalyserNode, data: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (const v of data) sum += ((v - 128) / 128) ** 2;
  return Math.min(1, Math.sqrt(sum / data.length) * 4);
}
