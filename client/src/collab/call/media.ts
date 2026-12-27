/**
 * This PC's side of the call's media (package 6A): the devices, opening the microphone (echo cancellation, noise
 * suppression and gain control on), the camera and a picked screen or window, the speaker, and a recording of the call's
 * sound kept on this PC. Nothing here starts by itself: each capture is opened by the panel when the person turns it on,
 * and ended (its track stopped, which ends the capture at once) when they turn it off. Joining needs no camera.
 */

export interface DeviceLists { microphones: MediaDeviceInfo[]; cameras: MediaDeviceInfo[]; speakers: MediaDeviceInfo[] }

export async function listDevices(): Promise<DeviceLists> {
  const all = await navigator.mediaDevices?.enumerateDevices?.().catch(() => [] as MediaDeviceInfo[]) ?? [];
  return { microphones: all.filter((d) => d.kind === 'audioinput'), cameras: all.filter((d) => d.kind === 'videoinput'), speakers: all.filter((d) => d.kind === 'audiooutput') };
}

/** Whether this window can send sound to a chosen speaker (HTMLMediaElement.setSinkId). */
export const canChooseOutput = (): boolean => typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;

export async function openMicrophone(deviceId: string | null): Promise<MediaStreamTrack> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  });
  return stream.getAudioTracks()[0]!;
}

export async function openCamera(deviceId: string | null): Promise<MediaStreamTrack> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 24, max: 30 } },
  });
  return stream.getVideoTracks()[0]!;
}

/** The screen or window: in the desktop shell, the one the person picked in the call's picker; in a browser, its own picker. */
export async function openScreen(): Promise<MediaStreamTrack> {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false });
  const track = stream.getVideoTracks()[0]!;
  try { track.contentHint = 'detail'; } catch { /* a hint only */ }
  return track;
}

/** Plays one participant's sound at the chosen volume on the chosen speaker; never sends anything. */
export async function routeAudio(el: HTMLAudioElement, stream: MediaStream | null, o: { volume: number; speaker: string | null }): Promise<unknown> {
  if (el.srcObject !== stream) el.srcObject = stream;
  el.volume = Math.max(0, Math.min(1, o.volume));
  if (canChooseOutput() && o.speaker !== null) {
    const target = o.speaker;
    const current = (el as HTMLAudioElement & { sinkId?: string }).sinkId;
    if (current !== target) await (el as HTMLAudioElement & { setSinkId(id: string): Promise<void> }).setSinkId(target);
  }
  if (stream && el.paused) await el.play().catch(() => undefined);
  return null;
}

/**
 * A recording of the call's sound on this PC: this device's microphone and everyone else's sound, mixed, as WebM/Opus. It
 * runs only while the room allows recording, everyone sees who records, and the file stays on this PC (saved where the
 * person chooses when it ends). Nothing is sent anywhere.
 */
export class CallRecorder {
  private ctx: AudioContext | null = null;
  private dest: MediaStreamAudioDestinationNode | null = null;
  private rec: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private readonly sources = new Map<string, MediaStreamAudioSourceNode>();

  get running(): boolean { return this.rec?.state === 'recording'; }

  start(): void {
    if (this.running) return;
    this.ctx = new AudioContext();
    this.dest = this.ctx.createMediaStreamDestination();
    this.chunks = [];
    this.rec = new MediaRecorder(this.dest.stream, MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? { mimeType: 'audio/webm;codecs=opus' } : undefined);
    this.rec.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
    this.rec.start(1000);
  }

  /** The sound to record: each stream by a key (this device, or a participant); a key with no stream is taken out. */
  feed(key: string, stream: MediaStream | null): void {
    if (!this.ctx || !this.dest) return;
    const had = this.sources.get(key);
    if (had && had.mediaStream === stream) return;
    if (had) { had.disconnect(); this.sources.delete(key); }
    if (stream && stream.getAudioTracks().length) {
      const src = this.ctx.createMediaStreamSource(stream);
      src.connect(this.dest);
      this.sources.set(key, src);
    }
  }

  /** Ends the recording and hands back the file (or null when nothing was recorded). */
  stop(): Promise<Blob | null> {
    const rec = this.rec;
    if (!rec) return Promise.resolve(null);
    return new Promise((resolve) => {
      rec.onstop = () => {
        for (const s of this.sources.values()) s.disconnect();
        this.sources.clear();
        void this.ctx?.close();
        this.ctx = null; this.dest = null; this.rec = null;
        resolve(this.chunks.length ? new Blob(this.chunks, { type: 'audio/webm' }) : null);
      };
      if (rec.state !== 'inactive') rec.stop(); else rec.onstop?.(new Event('stop'));
    });
  }
}

/**
 * How loud a stream is now, 0 to 1, for a person's orb (it lights while they speak). One audio context for the panel; each
 * meter is an analyser on its stream, read only by the animation loop, never sent or kept. Closed with its tile.
 */
let meterCtx: AudioContext | null = null;
export interface LevelMeter { read(): number; close(): void }
export function levelMeter(stream: MediaStream | null): LevelMeter {
  if (!stream || !stream.getAudioTracks().length || typeof AudioContext === 'undefined') return { read: () => 0, close: () => undefined };
  try {
    meterCtx ??= new AudioContext();
    if (meterCtx.state === 'suspended') void meterCtx.resume().catch(() => undefined);
    const src = meterCtx.createMediaStreamSource(stream);
    const an = meterCtx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    return {
      read: () => { an.getFloatTimeDomainData(buf); let s = 0; for (const v of buf) s += v * v; return Math.min(1, Math.sqrt(s / buf.length) * 5); },
      close: () => { try { src.disconnect(); an.disconnect(); } catch { /* gone */ } },
    };
  } catch { return { read: () => 0, close: () => undefined }; }
}

/** One agent utterance played once on this device, whatever reaches it twice after a reconnect (the seam's page half). */
export class UtteranceOnce {
  private readonly seen = new Set<string>();
  constructor(private readonly max = 256) {}
  first(utteranceId: string): boolean {
    if (this.seen.has(utteranceId)) return false;
    this.seen.add(utteranceId);
    while (this.seen.size > this.max) this.seen.delete(this.seen.values().next().value!);
    return true;
  }
}
