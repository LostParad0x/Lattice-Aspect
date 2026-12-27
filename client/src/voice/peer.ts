/**
 * The page's half of a call (2026-10-29; on the ChatGPT subscription since 2026-11-02): the microphone and the speaker
 * on a WebRTC peer, and the call's data channel ("oai-events"). Every event the channel carries is handed to the store,
 * which forwards it to the service; the page sends on the channel only items the service wrote (results, context,
 * pausing the input), never anything of its own. Ending a call here means stopping the microphone and closing the peer.
 */
export interface PeerEvents {
  started?: () => void;
  closed?: (reason?: string) => void;
  failed?: (why: string) => void;
  level?: (level: number) => void;
  /** The voice's own level as it plays, so the page can show it speaking (2026-10-30). */
  output?: (level: number) => void;
  /** Every event the data channel carries, parsed, with the page's receive time. */
  event?: (event: Record<string, unknown> & { type: string }) => void;
}

export interface MediaDeps {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  createPeer(): RTCPeerConnection;
  createAudio(): HTMLAudioElement;
  createAudioContext?(): AudioContext;
}

export const browserMedia: MediaDeps = {
  getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
  createPeer: () => new RTCPeerConnection(),
  createAudio: () => {
    const a = new Audio();
    a.autoplay = true;
    return a;
  },
  createAudioContext: () => new AudioContext(),
};

export interface CallPeer {
  /** Microphone, peer and offer; resolves with the SDP offer once ICE gathering is done. */
  offer(deviceId?: string): Promise<string>;
  answer(sdp: string): Promise<void>;
  setMuted(muted: boolean): void;
  /** Lower the speaker briefly (barge-in), then restore it. */
  duck(ms: number): void;
  /** Hold the speaker silent (barge-in) until released; nothing the model says in the meantime is heard. */
  silence(on: boolean): void;
  /** Put one service-written event on the data channel. False when the channel is not open. */
  send(event: Record<string, unknown>): boolean;
  close(): void;
  readonly micLabel: string;
}

export class WebRtcPeer implements CallPeer {
  private pc?: RTCPeerConnection;
  private mic?: MediaStream;
  private audio?: HTMLAudioElement;
  private ctx?: AudioContext;
  private meter?: number;
  private outMeter?: number;
  private duckTimer?: number;
  private events?: RTCDataChannel;
  private silenced = false;
  micLabel = '';

  constructor(private readonly on: PeerEvents, private readonly media: MediaDeps = browserMedia) {}

  async offer(deviceId?: string): Promise<string> {
    // the page's own echo cancellation keeps the assistant's voice out of the microphone
    this.mic = await this.media.getUserMedia({ audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    this.micLabel = this.mic.getAudioTracks()[0]?.label ?? '';
    const pc = this.media.createPeer();
    this.pc = pc;
    this.audio = this.media.createAudio();
    pc.addEventListener('track', (e) => {
      if (!this.audio) return;
      const stream = new MediaStream([e.track]);
      this.audio.srcObject = stream;
      this.measureOutput(stream);
      void this.audio.play().catch(() => this.on.failed?.('The browser blocked the call audio. Click anywhere on the page to allow it.'));
    });
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') this.on.failed?.('The audio connection failed.');
      if (pc.connectionState === 'closed' || pc.connectionState === 'disconnected') this.on.closed?.(pc.connectionState);
    });
    for (const track of this.mic.getAudioTracks()) pc.addTrack(track, this.mic);
    const events = pc.createDataChannel('oai-events');
    this.events = events;
    events.addEventListener('message', (e) => {
      let event: (Record<string, unknown> & { type?: unknown }) | undefined;
      try { event = JSON.parse(String(e.data)) as Record<string, unknown>; } catch { return; }
      if (!event || typeof event.type !== 'string') return;
      if (event.type === 'session.started') this.on.started?.();
      this.on.event?.(event as Record<string, unknown> & { type: string });
    });
    this.startMeter();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this.iceGathered(pc);
    const sdp = pc.localDescription?.sdp;
    if (!sdp) throw new Error('The browser did not produce a WebRTC offer.');
    return sdp;
  }

  private iceGathered(pc: RTCPeerConnection): Promise<void> {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => { pc.removeEventListener('icegatheringstatechange', check); reject(new Error('Timed out gathering network candidates.')); }, 10_000);
      function check() {
        if (pc.iceGatheringState !== 'complete') return;
        window.clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', check);
        resolve();
      }
      pc.addEventListener('icegatheringstatechange', check);
    });
  }

  async answer(sdp: string): Promise<void> {
    await this.pc?.setRemoteDescription({ type: 'answer', sdp });
  }

  /** Muting stops the microphone track itself: nothing is captured or sent while muted. */
  setMuted(muted: boolean): void {
    for (const t of this.mic?.getAudioTracks() ?? []) t.enabled = !muted;
  }

  duck(ms: number): void {
    if (!this.audio) return;
    this.audio.volume = 0.05;
    window.clearTimeout(this.duckTimer);
    this.duckTimer = window.setTimeout(() => { if (this.audio && !this.silenced) this.audio.volume = 1; }, ms);
  }

  silence(on: boolean): void {
    this.silenced = on;
    if (this.audio) this.audio.volume = on ? 0 : 1;
  }

  send(event: Record<string, unknown>): boolean {
    if (this.events?.readyState !== 'open') return false;
    try { this.events.send(JSON.stringify(event)); return true; } catch { return false; }
  }

  /** The voice's level, read from the stream the speaker plays; display only, never a decision. */
  private measureOutput(stream: MediaStream): void {
    if (!this.ctx || !this.on.output) return;
    try {
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 512;
      this.ctx.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      const tick = () => {
        this.on.output?.(rms(analyser, data));
        this.outMeter = window.setTimeout(tick, 80);
      };
      tick();
    } catch {
      // no level; the audio itself plays as before
    }
  }

  /** A level meter so the microphone being live is visible, not just stated. */
  private startMeter(): void {
    if (!this.mic || !this.media.createAudioContext) return;
    try {
      this.ctx = this.media.createAudioContext();
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 512;
      this.ctx.createMediaStreamSource(this.mic).connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      const tick = () => {
        const enabled = this.mic?.getAudioTracks().some((t) => t.enabled && t.readyState === 'live');
        this.on.level?.(enabled ? rms(analyser, data) : 0);
        this.meter = window.setTimeout(tick, 80);
      };
      tick();
    } catch {
      // no meter; the call itself is unaffected
    }
  }

  close(): void {
    window.clearTimeout(this.meter);
    window.clearTimeout(this.outMeter);
    window.clearTimeout(this.duckTimer);
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    this.mic = undefined;
    try { this.pc?.close(); } catch { /* already closed */ }
    this.pc = undefined;
    this.events = undefined;
    if (this.audio) { this.audio.srcObject = null; this.audio = undefined; }
    void this.ctx?.close().catch(() => undefined);
    this.ctx = undefined;
    this.on.level?.(0);
    this.on.output?.(0);
  }
}

/**
 * QA stand-in (the service runs with AGENTIC_OS_VOICE_SIMULATE=1): no WebRTC and nothing leaves the PC. The microphone
 * is still opened when the browser allows it, so the meter and the mute behave as in a real call.
 */
export class SimulatedPeer implements CallPeer {
  private mic?: MediaStream;
  private timer?: number;
  micLabel = 'Simulated';
  constructor(private readonly on: PeerEvents, private readonly media: Pick<MediaDeps, 'getUserMedia'> = browserMedia) {}
  async offer(deviceId?: string): Promise<string> {
    try {
      this.mic = await this.media.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true, video: false });
      this.micLabel = `${this.mic.getAudioTracks()[0]?.label ?? 'Microphone'} (simulated call)`;
    } catch {
      this.micLabel = 'No microphone (simulated call)';
    }
    let t = 0;
    const tick = () => {
      t += 1;
      // no microphone means no level: a made-up one would trigger barge-in on its own
      const on = !!this.mic && this.mic.getAudioTracks().some((x) => x.enabled);
      this.on.level?.(on ? 0.15 + 0.12 * Math.abs(Math.sin(t / 3)) : 0);
      this.on.output?.(t % 40 < 18 ? 0.25 + 0.35 * Math.abs(Math.sin(t / 1.7)) : 0);
      this.timer = window.setTimeout(tick, 120);
    };
    tick();
    return 'simulated-offer';
  }
  async answer(): Promise<void> {}
  setMuted(muted: boolean): void {
    for (const tr of this.mic?.getAudioTracks() ?? []) tr.enabled = !muted;
  }
  duck(): void {}
  silence(): void {}
  send(): boolean { return true; }
  close(): void {
    window.clearTimeout(this.timer);
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    this.mic = undefined;
    this.on.level?.(0);
    this.on.output?.(0);
  }
}

/** Root-mean-square level of an analyser's current frame, scaled to 0..1 for display. */
function rms(analyser: AnalyserNode, data: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (const v of data) sum += ((v - 128) / 128) ** 2;
  return Math.min(1, Math.sqrt(sum / data.length) * 4);
}
