import type { IceCandidate, SignalKind } from '@shared/collab/call';
import { bitrateFor, readStats, qualityOf, scaleFor, type Quality } from './health';

/**
 * The call's peer mesh in the page (package 6A). One RTCPeerConnection per other participant, media peer to peer: the
 * service and the engines carry only the signals (offers, answers, candidates), and the host never sees media. Network:
 * the page contacts the other participants' devices and only the STUN and TURN servers this device's settings name
 * (docs/NETWORK.md).
 *
 * Each connection has three fixed media lines, in order: the microphone, the camera, the screen. Turning the camera or the
 * screen on or off replaces the track on its line (no new negotiation), and the receiving side knows which video is a
 * screen by its line. A small data channel on each connection carries what the receiver wants to receive: a camera it does
 * not show is not sent to it (selective video). The one who sends an offer is the device with the lower id (the other
 * answers and never offers first), so two devices never offer each other at once; each connection has a session id, and a
 * signal for an older connection is ignored.
 *
 * Sending adapts to the call: a camera or screen gets less bandwidth the more people there are and on a poor link
 * (health.ts bitrateFor). Receiving media grants no control of anything: video and sound are shown and played, nothing
 * else is taken from a connection.
 */

export interface SignalOut { to: string; sid: string; type: SignalKind; sdp: string | null; candidate: IceCandidate | null }

export interface RemoteMedia { audio: MediaStream | null; camera: MediaStream | null; screen: MediaStream | null }
export interface LinkStatus { state: RTCPeerConnectionState; quality: Quality; turnErrors: number; relayed: boolean }

export interface MeshOptions {
  self: string;
  send(out: SignalOut): Promise<unknown>;
  iceServers(): Promise<RTCIceServer[]>;
  onMedia(deviceId: string, media: RemoteMedia | null): void;
  onStatus(deviceId: string, status: LinkStatus | null): void;
  /** How many are in the call, for the sending budget. */
  participants(): number;
}

interface LocalTracks { mic: MediaStreamTrack | null; camera: MediaStreamTrack | null; screen: MediaStreamTrack | null }
const LINES = ['mic', 'camera', 'screen'] as const;

const newSid = () => `s${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

class Link {
  readonly pc: RTCPeerConnection;
  readonly initiator: boolean;
  private makingOffer = false;
  private ignoreOffer = false;
  private readonly meta: RTCDataChannel;
  private readonly media: RemoteMedia = { audio: null, camera: null, screen: null };
  /** What the other side wants to receive from this device (its selective video). */
  private wants = { camera: true, screen: true };
  private local: LocalTracks = { mic: null, camera: null, screen: null };
  status: LinkStatus = { state: 'new', quality: 'unknown', turnErrors: 0, relayed: false };
  private prev: { lost: number; received: number } | undefined;
  private closed = false;
  private pendingCandidates: RTCIceCandidateInit[] = [];

  constructor(readonly remote: string, readonly sid: string, ice: RTCIceServer[], private readonly o: MeshOptions, local: LocalTracks) {
    this.initiator = o.self < remote;
    this.pc = new RTCPeerConnection({ iceServers: ice, bundlePolicy: 'max-bundle' });
    this.local = local;
    this.meta = this.pc.createDataChannel('lattice-call', { negotiated: true, id: 0 });
    this.meta.onmessage = (e) => this.onMeta(e.data);
    this.pc.onicecandidate = ({ candidate }) => {
      if (!candidate || this.closed) return;
      const c = candidate.toJSON();
      void this.o.send({ to: remote, sid, type: 'candidate', sdp: null, candidate: { candidate: c.candidate ?? '', sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null } }).catch(() => undefined);
    };
    this.pc.onicecandidateerror = (e) => {
      const url = (e as RTCPeerConnectionIceErrorEvent).url ?? '';
      if (/^turns?:/.test(url)) { this.status = { ...this.status, turnErrors: this.status.turnErrors + 1 }; this.o.onStatus(remote, this.status); }
    };
    this.pc.onconnectionstatechange = () => { this.status = { ...this.status, state: this.pc.connectionState }; this.o.onStatus(remote, this.status); if (this.pc.connectionState === 'failed') void this.restart(); };
    this.pc.ontrack = (e) => this.onTrack(e);
    this.pc.onnegotiationneeded = () => { void this.offer(); };
    if (this.initiator) {
      // the three lines, in their fixed order; the answerer's are made from the offer in the same order
      for (const line of LINES) this.pc.addTransceiver(line === 'mic' ? 'audio' : 'video', { direction: 'sendrecv' });
      void this.applyTracks();
    }
    queueMicrotask(() => { if (!this.closed) this.o.onStatus(remote, this.status); });
  }

  private line(i: number): RTCRtpTransceiver | undefined { return this.pc.getTransceivers()[i]; }

  /** Puts this device's tracks on its lines, as the other side wants them. */
  async applyTracks(): Promise<void> {
    const want = [this.local.mic, this.wants.camera ? this.local.camera : null, this.wants.screen ? this.local.screen : null];
    for (let i = 0; i < LINES.length; i++) {
      const t = this.line(i);
      if (!t || t.currentDirection === 'stopped') continue;
      if (t.sender.track !== want[i]) await t.sender.replaceTrack(want[i] ?? null).catch(() => undefined);
    }
    await this.adapt();
  }

  setLocal(local: LocalTracks): void {
    this.local = local;
    void this.applyTracks();
  }

  /** Tells the other side what this page shows of it, so it sends only that. */
  setWants(w: { camera: boolean; screen: boolean }): void {
    if (this.meta.readyState === 'open') this.meta.send(JSON.stringify({ t: 'want', camera: w.camera, screen: w.screen }));
    else this.meta.addEventListener('open', () => this.setWants(w), { once: true });
  }

  private onMeta(data: unknown): void {
    if (typeof data !== 'string' || data.length > 512) return;
    try {
      const m = JSON.parse(data) as { t?: string; camera?: unknown; screen?: unknown };
      if (m.t === 'want') { this.wants = { camera: m.camera !== false, screen: m.screen !== false }; void this.applyTracks(); }
    } catch { /* not ours */ }
  }

  private onTrack(e: RTCTrackEvent): void {
    const i = this.pc.getTransceivers().indexOf(e.transceiver);
    const kind = i === 0 ? 'audio' : i === 1 ? 'camera' : i === 2 ? 'screen' : null;
    if (!kind) return;
    this.media[kind] = new MediaStream([e.track]);
    e.track.onunmute = () => this.o.onMedia(this.remote, { ...this.media });
    e.track.onmute = () => this.o.onMedia(this.remote, { ...this.media });
    this.o.onMedia(this.remote, { ...this.media });
  }

  private async offer(): Promise<void> {
    // only the initiator offers; the answerer's tracks ride on its answers
    if (!this.initiator || this.closed) return;
    try {
      this.makingOffer = true;
      await this.pc.setLocalDescription();
      await this.o.send({ to: this.remote, sid: this.sid, type: 'offer', sdp: this.pc.localDescription?.sdp ?? '', candidate: null });
    } catch { /* the next negotiation tries again */ } finally { this.makingOffer = false; }
  }

  async onSignal(type: SignalKind, sdp: string | null, candidate: IceCandidate | null): Promise<void> {
    if (this.closed) return;
    if (type === 'bye') { this.close(); return; }
    if (type === 'candidate' && candidate) {
      const init = { candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? undefined, sdpMLineIndex: candidate.sdpMLineIndex ?? undefined };
      if (!this.pc.remoteDescription) { this.pendingCandidates.push(init); return; }
      try { await this.pc.addIceCandidate(init); } catch { if (!this.ignoreOffer) { /* a candidate for a description being replaced */ } }
      return;
    }
    if ((type !== 'offer' && type !== 'answer') || !sdp) return;
    const collision = type === 'offer' && (this.makingOffer || this.pc.signalingState !== 'stable');
    this.ignoreOffer = this.initiator && collision;
    if (this.ignoreOffer) return;
    await this.pc.setRemoteDescription({ type, sdp });
    for (const c of this.pendingCandidates.splice(0)) await this.pc.addIceCandidate(c).catch(() => undefined);
    if (type === 'offer') {
      for (const t of this.pc.getTransceivers()) if (t.currentDirection !== 'stopped') t.direction = 'sendrecv';
      await this.applyTracks();
      await this.pc.setLocalDescription();
      await this.o.send({ to: this.remote, sid: this.sid, type: 'answer', sdp: this.pc.localDescription?.sdp ?? '', candidate: null });
    }
  }

  /** A connection that failed tries again with fresh ICE servers (TURN credentials expire). */
  private async restart(): Promise<void> {
    if (this.closed || !this.initiator) return;
    try { this.pc.setConfiguration({ iceServers: await this.o.iceServers(), bundlePolicy: 'max-bundle' }); this.pc.restartIce(); } catch { /* reported as failed */ }
  }

  /** The link's numbers, its quality, and the sending budget for its camera and screen. */
  async adapt(): Promise<void> {
    if (this.closed) return;
    try {
      const s = readStats(await this.pc.getStats() as unknown as { forEach(cb: (v: Record<string, unknown>) => void): void }, this.prev);
      this.prev = { lost: s.lost, received: s.received };
      const quality = qualityOf(s);
      if (quality !== this.status.quality || s.relayed !== this.status.relayed) { this.status = { ...this.status, quality, relayed: s.relayed }; this.o.onStatus(this.remote, this.status); }
      for (const [i, kind] of [[1, 'camera'], [2, 'screen']] as const) {
        const sender = this.line(i)?.sender;
        if (!sender?.track) continue;
        const params = sender.getParameters();
        if (!params.encodings?.length) continue;
        const max = bitrateFor(kind, this.o.participants(), quality);
        if (params.encodings[0]!.maxBitrate === max) continue;
        params.encodings[0]!.maxBitrate = max;
        params.encodings[0]!.scaleResolutionDownBy = scaleFor(kind, max);
        await sender.setParameters(params).catch(() => undefined);
      }
    } catch { /* stats are a hint */ }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.meta.close(); } catch { /* closing */ }
    this.pc.close();
    this.o.onMedia(this.remote, null);
    this.o.onStatus(this.remote, null);
  }
}

export class Mesh {
  private readonly links = new Map<string, Link>();
  private local: LocalTracks = { mic: null, camera: null, screen: null };
  private readonly wants = new Map<string, { camera: boolean; screen: boolean }>();
  private timer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly o: MeshOptions) {
    this.timer = setInterval(() => { for (const l of this.links.values()) void l.adapt(); }, 3_000);
  }

  setLocal(local: LocalTracks): void {
    this.local = local;
    for (const l of this.links.values()) l.setLocal(local);
  }

  /** Makes a connection to each participant this device offers to, and closes those to anyone who left. */
  async reconcile(participants: readonly string[]): Promise<void> {
    if (this.closed) return;
    const others = new Set(participants.filter((d) => d !== this.o.self));
    for (const [d, l] of [...this.links]) if (!others.has(d)) { l.close(); this.links.delete(d); }
    for (const d of others) {
      if (this.links.has(d) || this.opening.has(d) || this.o.self > d) continue; // the device with the lower id offers; the other waits for it
      this.opening.add(d);
      try { await this.open(d, newSid()); } finally { this.opening.delete(d); }
    }
  }

  private readonly opening = new Set<string>();

  private async open(remote: string, sid: string): Promise<Link> {
    const ice = await this.o.iceServers().catch(() => [] as RTCIceServer[]);
    const old = this.links.get(remote);
    if (old) old.close();
    const link = new Link(remote, sid, ice, this.o, this.local);
    this.links.set(remote, link);
    const w = this.wants.get(remote);
    if (w) link.setWants(w);
    return link;
  }

  async onSignal(from: string, sid: string, type: SignalKind, sdp: string | null, candidate: IceCandidate | null): Promise<void> {
    if (this.closed) return;
    let link = this.links.get(from);
    // a new offer under a new session: the other side made a new connection (after its reconnect), so this side follows
    if (type === 'offer' && (!link || link.sid !== sid) && this.o.self > from) link = await this.open(from, sid);
    if (!link || link.sid !== sid) return;
    await link.onSignal(type, sdp, candidate).catch(() => undefined);
  }

  /** Whether this page shows a participant's camera (selective video): one it does not show is not sent to it. */
  setWants(remote: string, w: { camera: boolean; screen: boolean }): void {
    this.wants.set(remote, w);
    this.links.get(remote)?.setWants(w);
  }

  drop(remote: string): void {
    this.links.get(remote)?.close();
    this.links.delete(remote);
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    for (const l of this.links.values()) l.close();
    this.links.clear();
  }
}
