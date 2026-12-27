import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { Viewer } from '../call.js';
import type { TalkSession, TalkTransport } from './session.js';
import { TALK_MIC, TALK_PROTOCOL, TALK_FRAME_HEADER_BYTES, type TalkServerMessage } from '../../../shared/voice-talk.js';

/**
 * Voice talk's audio socket (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package H): one WebSocket per talk call, at
 * /api/voice/calls/<callId>/talk on the page's own origin, on this PC's listener or through the remote door. The
 * service's upgrade router (server/start.ts) admits it exactly as it admits a terminal socket, with the same functions:
 * on this PC the Host is one of the service's loopback names, the Origin the app's own and the page key's cookie held;
 * through the door, the door's own checks, a paired device and the door's HTTPS origin. Then this file:
 *
 * - refuses it while the Voice talk module is off (404, as any module-off route) or the service is closing (503);
 * - needs both subprotocols the page sends, `aos-voice-talk.1` and `aos-voice-page.<PAGE_ID>` (a browser socket can
 *   carry no header, so the page's voice identity, the x-agentic-os-voice-page of the HTTP routes, rides there), else 400;
 * - lets only the page that started the call in, while the call runs (VoiceService.talkSessionFor): another page 403,
 *   an unknown call or one on GPT-Live 404, a call that ended 410;
 * - answers with `aos-voice-talk.1` selected (a browser fails a socket whose answer selects nothing it offered);
 * - binds the socket to the call's TalkSession: binary frames to acceptFrame, text frames to acceptText, the session's
 *   messages and speech frames out. A second socket for the same call is told `busy` and closed; the first carries on.
 *
 * Limits: no message is larger than a few microphone frames, and the page may send what 16 kHz audio and its played
 * reports need, with room for a short backlog after a stall, and no more; past either the socket is closed (1009, or
 * 1008 for the rate). Speech the page does not take is not queued without end: past a bound the socket is closed. The
 * socket closes when the call ends (the session's last `state: closed`, or its end), when its device is revoked (the
 * door's hook, which also ends the call through VoiceService.deviceRevoked), when the door closes and at shutdown.
 * Unbinding never ends the call: a page that is gone is noticed by the call's own heartbeat. Nothing is compressed
 * (perMessageDeflate off: audio does not compress, and a deflate window per socket is memory for nothing).
 */

/** The subprotocol of this talk protocol version; the answer selects it. */
export const TALK_SOCKET_PROTOCOL = `aos-voice-talk.${TALK_PROTOCOL}`;
/** The second subprotocol: the page's voice identity after this prefix. */
export const TALK_PAGE_PROTOCOL = 'aos-voice-page.';
const PAGE_ID = /^[A-Za-z0-9_-]{16,64}$/;
const CALL_PATH = /^\/api\/voice\/calls\/([A-Za-z0-9_-]{1,80})\/talk$/;

/** One microphone frame: the header and 20 ms of 16-bit samples at 16 kHz (652 bytes). */
const MIC_FRAME_BYTES = TALK_FRAME_HEADER_BYTES + TALK_MIC.frameSamples * 2;
/** Microphone frames a second (50), plus the player's played reports (at most about 10). */
const MIC_FRAMES_PER_SECOND = TALK_MIC.rate / TALK_MIC.frameSamples;

export interface TalkSocketLimits {
  /** The largest message, either kind. */
  maxPayload: number;
  /** Messages a second, sustained, and how many may come at once after a stall. */
  messagesPerSecond: number;
  messageBurst: number;
  /** Bytes a second, sustained, and how many may come at once after a stall. */
  bytesPerSecond: number;
  byteBurst: number;
  /** Speech queued for the page and not yet sent; past it the page is not taking it, and the socket is closed. */
  maxBuffered: number;
  /** How often the socket is pinged; one missed pong closes it. */
  heartbeatMs: number;
}

/**
 * Fitted to 16 kHz mono audio: up to 100 ms of it in one message (3,212 bytes); 50 microphone frames and about 10 played
 * reports a second, allowed at 1.25 times that (75 messages a second) and the audio's 32.6 KB a second at 1.5 times
 * (48 KiB); about three seconds' worth may come at once after a stall (the door's network can deliver a backlog together).
 * Speech queued past 4 MiB (some 45 seconds at 44.1 kHz) means the page is not reading.
 */
export const TALK_SOCKET_LIMITS: TalkSocketLimits = {
  maxPayload: 4 * 1024,
  messagesPerSecond: Math.round((MIC_FRAMES_PER_SECOND + 10) * 1.25),
  messageBurst: (MIC_FRAMES_PER_SECOND + 10) * 3,
  bytesPerSecond: 48 * 1024,
  byteBurst: 3 * MIC_FRAMES_PER_SECOND * MIC_FRAME_BYTES + 8 * 1024,
  maxBuffered: 4 * 1024 * 1024,
  heartbeatMs: 30_000,
};

/** What admitted the socket: through the door, the paired device it came from. */
export interface TalkAdmission { deviceId?: string }

/** What the socket asks of a call's session (TalkSession). */
type Session = Pick<TalkSession, 'connect' | 'acceptFrame' | 'acceptText' | 'isClosed'>;

/** The service's side the socket needs: the voice service while the Voice talk module is on (undefined: refused as off). */
export interface TalkSocketDeps {
  voice(): { talkSessionFor(callId: string, viewer: Viewer): Session } | undefined;
  stopping(): boolean;
  limits?: Partial<TalkSocketLimits>;
  now?(): number;
}

export interface TalkSockets {
  /** The call a talk socket's address names, or undefined when the address is not a talk socket's. */
  callOf(url: string | undefined): string | undefined;
  /** An admitted upgrade to a talk socket: refused with a status, or bound to the call's session. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, callId: string, admitted: TalkAdmission, refuse: (status: number) => void): void;
  /** Closes every talk socket on this listener (the door closing, or shutdown). */
  close(reason?: string): void;
  /** Closes the talk sockets a revoked device holds. */
  closeDevice(deviceId: string): void;
}

/** A token bucket: `capacity` at once, refilled at `perSecond`. */
class Bucket {
  private level: number;
  private at: number;
  constructor(private readonly capacity: number, private readonly perSecond: number, private readonly now: () => number) {
    this.level = capacity;
    this.at = now();
  }
  take(n: number): boolean {
    const t = this.now();
    this.level = Math.min(this.capacity, this.level + ((t - this.at) / 1000) * this.perSecond);
    this.at = t;
    if (this.level < n) return false;
    this.level -= n;
    return true;
  }
}

/** The session lookup's refusals, as upgrade statuses. */
const LOOKUP_STATUS: Record<string, number> = { NOT_FOUND: 404, FORBIDDEN: 403, GONE: 410 };

/** The subprotocols a request offers (Sec-WebSocket-Protocol, comma separated, possibly in several headers). */
function offered(req: IncomingMessage): string[] {
  const raw = req.headers['sec-websocket-protocol'];
  return (Array.isArray(raw) ? raw.join(',') : raw ?? '').split(',').map((p) => p.trim()).filter(Boolean);
}

/** The talk sockets of one listener (this PC's or the door's). */
export function talkSockets(deps: TalkSocketDeps): TalkSockets {
  const limits = { ...TALK_SOCKET_LIMITS, ...deps.limits };
  const now = deps.now ?? Date.now;
  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.maxPayload, perMessageDeflate: false, handleProtocols: (protocols) => (protocols.has(TALK_SOCKET_PROTOCOL) ? TALK_SOCKET_PROTOCOL : false) });
  const alive = new WeakMap<WebSocket, boolean>();
  const devices = new Map<WebSocket, string>();
  // a call that ended closes its socket even if the session's own end never reached it (the heartbeat looks too)
  const sessions = new Map<WebSocket, Pick<TalkSession, 'isClosed'>>();

  const bind = (ws: WebSocket, session: Session, deviceId: string | undefined) => {
    // first, before any path can return (2026-11-20): a socket refused here (the call ended, busy) is still open while its
    // close handshake runs, and a malformed or oversized frame from the peer meanwhile is an 'error' event; with no
    // listener that error would be thrown, and nothing in the service catches it. A bound socket also unbinds on it, below.
    ws.on('error', () => undefined);
    const end =(code: number, reason: string) => { if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reason); };
    if (session.isClosed) return end(1000, 'The call ended.');
    const transport: TalkTransport & { end(): void } = {
      send: (m: TalkServerMessage) => {
        if (ws.readyState !== ws.OPEN) return;
        ws.send(JSON.stringify(m));
        if (m.type === 'state' && m.state === 'closed') end(1000, 'The call ended.');
      },
      frame: (bytes: Uint8Array) => {
        if (ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > limits.maxBuffered) return end(1013, 'The page is not taking the voice.');
        ws.send(bytes, { binary: true });
      },
      end: () => end(1000, 'The call ended.'),
    };
    let unbind: (() => void) | undefined;
    try {
      unbind = session.connect(transport);
    } catch (error) {
      if ((error as { code?: string }).code !== 'CONFLICT') return end(1011, 'The call could not take this connection.');
      const busy: TalkServerMessage = { type: 'error', code: 'busy', message: 'Another connection is already carrying this call.', fatal: true };
      ws.send(JSON.stringify(busy));
      return end(1008, 'busy');
    }
    alive.set(ws, true);
    sessions.set(ws, session);
    if (deviceId) devices.set(ws, deviceId);
    const messages = new Bucket(limits.messageBurst, limits.messagesPerSecond, now);
    const bytes = new Bucket(limits.byteBurst, limits.bytesPerSecond, now);
    const release = () => {
      devices.delete(ws);
      sessions.delete(ws);
      const u = unbind;
      unbind = undefined;
      u?.();
    };
    ws.on('pong', () => alive.set(ws, true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!unbind) return;
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      if (!messages.take(1) || !bytes.take(buf.byteLength)) {
        release();
        return end(1008, 'The page sent more than a voice call carries.');
      }
      if (isBinary) session.acceptFrame(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      else session.acceptText(buf.toString('utf8'));
    });
    ws.on('close', release);
    ws.on('error', release);
    // a call that ended while the socket was being made: closed now
    if (session.isClosed) transport.end();
  };

  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (sessions.get(ws)?.isClosed) { ws.close(1000, 'The call ended.'); continue; }
      if (alive.get(ws) === false) { ws.terminate(); continue; }
      alive.set(ws, false);
      ws.ping();
    }
  }, limits.heartbeatMs);
  beat.unref();

  return {
    callOf(url) {
      return CALL_PATH.exec((url ?? '').split('?')[0] ?? '')?.[1];
    },
    upgrade(req, socket, head, callId, admitted, refuse) {
      if (deps.stopping()) return refuse(503);
      const voice = deps.voice();
      if (!voice) return refuse(404);
      const protocols = offered(req);
      const pages = protocols.filter((p) => p.startsWith(TALK_PAGE_PROTOCOL)).map((p) => p.slice(TALK_PAGE_PROTOCOL.length));
      if (!protocols.includes(TALK_SOCKET_PROTOCOL) || pages.length !== 1 || !PAGE_ID.test(pages[0]!)) return refuse(400);
      const viewer: Viewer = { door: admitted.deviceId !== undefined, ...(admitted.deviceId ? { deviceId: admitted.deviceId } : {}), pageId: pages[0]! };
      let session: Session;
      try {
        session = voice.talkSessionFor(callId, viewer);
      } catch (error) {
        return refuse(LOOKUP_STATUS[(error as { code?: string }).code ?? ''] ?? 404);
      }
      if (session.isClosed) return refuse(410);
      wss.handleUpgrade(req, socket, head, (ws) => bind(ws, session, admitted.deviceId));
    },
    close(reason = 'Lattice Aspect is shutting down.') {
      clearInterval(beat);
      for (const ws of wss.clients) ws.close(1001, reason);
      wss.close();
    },
    closeDevice(deviceId) {
      for (const [ws, owner] of devices) if (owner === deviceId) ws.close(1008, 'This device was revoked.');
    },
  };
}
