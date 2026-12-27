import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { sameKey } from '../../lib/page-key.js';
import { CollabIpcError, type CollabBody, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import {
  DOC_CLOSE, DOC_FRAME, DOC_LIVE_LIMITS, DOC_SOCKET_APPROVAL, DOC_SOCKET_PATH, DOC_SOCKET_PROTOCOL, frameJson, readFrame, toB64url,
  type DocAckInfo, type DocClosingInfo, type DocFrameKind, type DocOpenedInfo, type DocPulledInfo,
} from '../../../shared/collab/doc-live.js';
import type { DocHint } from './hub.js';

/**
 * The live editing socket of a shared document (package 4E): one WebSocket per open editor, at
 * /api/collab/projects/<projectId>/docs/<docId>/live on the page's own origin. The service's upgrade router
 * (server/start.ts) admits it exactly as it admits a terminal or talk socket, with the same function: on this PC the Host
 * is one of the service's loopback names, the Origin the app's own and the page key's cookie held; through the remote
 * door, the door's own checks and a paired device. Then this file:
 *
 * - refuses it while the collaboration module is off (404) or the service is closing (503);
 * - needs the protocol's subprotocol and the page's approval token as the second one (400 without them, 403 for a token
 *   that is not this start's), and answers with the protocol selected;
 * - through the remote door, opens the document read-only: cursors are passed on, text changes are refused (`ack`
 *   refused, read-only), as editing is the PC's only;
 * - opens one editor session in the engine (package 4C's doc.open, then the state in parts with doc.read), and carries
 *   the page's updates to doc.push and its pulls to doc.pull, one engine request of each kind at a time.
 *
 * Bounds, so a slow or misbehaving page cannot grow the service's or the engine's memory: messages and bytes a second,
 * each message's size (the ws server's own maxPayload), pushes waiting behind the one in the engine (32, 2 MiB), one pull
 * in flight with only the newest waiting, cursors passed on at most ten a second (the newest wins), changed hints at most
 * twenty a second, and what the service holds unsent for the page (8 MiB): past any of them the socket is closed with a
 * reason. The page never waits for any of this to show its own typing (it applies its edit first and sends behind it).
 */

export type DocLiveLimits = { -readonly [K in keyof typeof DOC_LIVE_LIMITS]: number };

/** What a socket asks of the engine: the document ops, and hints for its document. */
export interface DocLiveEngine {
  request<O extends CollabOp>(op: O, body: CollabBody<O>): Promise<CollabResult<O>>;
  /** Hints for one document; null when the service already has as many listeners as it allows. */
  listen(projectId: string, docId: string, fn: (why: DocHint) => void): (() => void) | null;
}

export interface DocSocketDeps {
  /** The engine while the collaboration module is on (undefined: refused as off). */
  engine(): DocLiveEngine | undefined;
  approvalToken(): string;
  stopping(): boolean;
  limits?: Partial<DocLiveLimits>;
  now?(): number;
}

/** What admitted the socket: through the door, the paired device it came from. */
export interface DocAdmission { deviceId?: string }

export interface DocSockets {
  /** The project and document a socket's address names, or undefined when it is not a document socket's. */
  targetOf(url: string | undefined): { projectId: string; docId: string } | undefined;
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, target: { projectId: string; docId: string }, admitted: DocAdmission, refuse: (status: number) => void): void;
  close(reason?: string): void;
  closeDevice(deviceId: string): void;
  /** Open editor sessions on this listener (tests, and diagnostics). */
  readonly open: number;
}

/** A token bucket: `capacity` at once, refilled at `perSecond`. */
class Bucket {
  private level: number;
  private at: number;
  private readonly capacity: number;
  private readonly perSecond: number;
  private readonly now: () => number;
  constructor(capacity: number, perSecond: number, now: () => number) {
    this.capacity = capacity; this.perSecond = perSecond; this.now = now;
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

/** Where an editor session sends: the socket, or a test's stand-in. */
export interface EditorTransport {
  send(bytes: Uint8Array): void;
  buffered(): number;
  close(code: number, reason: string): void;
}

/** How the engine's refusals close the socket, with the words the page shows. */
const CLOSE_FOR: Record<string, [number, string]> = {
  'not-found': [DOC_CLOSE.gone, 'This document is not one you can see (it may have been removed, or your access changed).'],
  'not-live': [DOC_CLOSE.gone, 'This document is not a live text document on this PC yet.'],
  deleted: [DOC_CLOSE.gone, 'This document was deleted.'],
  forbidden: [DOC_CLOSE.refused, 'You may not open this document.'],
  'unknown-editor': [DOC_CLOSE.takenOver, 'This document was opened in another view on this PC; that view edits it now.'],
  busy: [DOC_CLOSE.tooLarge, 'Too many documents are open in editors at once; close one and open this again.'],
  'too-large': [DOC_CLOSE.tooLarge, 'That change was larger than one message carries.'],
};
const ENGINE_WORDS = 'Shared projects isn’t answering. Lattice Aspect keeps trying to connect.';

/**
 * One open editor: the page on one side, the engine's editor session on the other. Transport-agnostic so a test can
 * drive it through a real socket or directly.
 */
export class EditorSession {
  private readonly t: EditorTransport;
  private readonly engine: DocLiveEngine;
  private readonly projectId: string;
  private readonly docId: string;
  private readonly readOnly: boolean;
  private readonly deviceId: string | null;
  private readonly limits: DocLiveLimits;
  private readonly now: () => number;
  private editorId: string | null = null;
  private closed = false;
  private readonly queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private pushing = false;
  private pulling = false;
  private nextPull: Uint8Array | null = null;
  private aware: Uint8Array | null = null;
  private awareTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAwareAt = 0;
  private hintTimer: ReturnType<typeof setTimeout> | null = null;
  private lastHintAt = 0;
  private hintDue: DocHint | null = null;
  private unlisten: (() => void) | null = null;
  private readonly messages: Bucket;
  private readonly bytes: Bucket;
  readonly opened: Promise<boolean>;

  constructor(o: { transport: EditorTransport; engine: DocLiveEngine; projectId: string; docId: string; readOnly: boolean; deviceId?: string | null; limits?: Partial<DocLiveLimits>; now?: () => number }) {
    this.t = o.transport;
    this.engine = o.engine;
    this.projectId = o.projectId;
    this.docId = o.docId;
    this.readOnly = o.readOnly;
    this.deviceId = o.deviceId ?? null;
    this.limits = { ...DOC_LIVE_LIMITS, ...o.limits };
    this.now = o.now ?? Date.now;
    this.messages = new Bucket(this.limits.messageBurst, this.limits.messagesPerSecond, this.now);
    this.bytes = new Bucket(this.limits.byteBurst, this.limits.bytesPerSecond, this.now);
    this.opened = this.open();
  }

  get isClosed(): boolean { return this.closed; }

  private ref() { return { projectId: this.projectId as never, docId: this.docId }; }

  private send(kind: DocFrameKind, value: unknown, bytes?: Uint8Array): void {
    if (this.closed) return;
    if (this.t.buffered() > this.limits.maxBuffered) { this.end(DOC_CLOSE.tooLarge, { code: 'slow-page', message: 'This page was not taking the document\'s changes; open it again.' }); return; }
    this.t.send(frameJson(kind, value, bytes));
  }

  /** Closes with words the page shows; the engine's editor is closed too. */
  end(code: number, info: DocClosingInfo): void {
    if (this.closed) return;
    try { this.t.send(frameJson(DOC_FRAME.closing, info)); } catch { /* the socket went first */ }
    this.release();
    try { this.t.close(code, info.code.slice(0, 100)); } catch { /* already closed */ }
  }

  /** The page went away (or the socket closed): nothing more is asked, and the engine's editor is closed. */
  release(): void {
    if (this.closed) return;
    this.closed = true;
    this.unlisten?.();
    this.unlisten = null;
    if (this.awareTimer) { clearTimeout(this.awareTimer); this.awareTimer = null; }
    if (this.hintTimer) { clearTimeout(this.hintTimer); this.hintTimer = null; }
    this.queue.length = 0;
    this.queuedBytes = 0;
    const id = this.editorId;
    if (id) void this.engine.request('doc.close', { ...this.ref(), editorId: id }).catch(() => undefined);
  }

  /** A refusal or an engine that went away ends the socket; true when it did. */
  private refused(r: { ok?: boolean; code?: string | null; message?: string } | null, error?: unknown): boolean {
    if (error !== undefined) {
      if (this.closed) return true;
      this.end(DOC_CLOSE.engine, { code: error instanceof CollabIpcError ? 'engine' : 'failed', message: ENGINE_WORDS });
      return true;
    }
    if (!r || r.ok !== false) return false;
    const [close, words] = CLOSE_FOR[r.code ?? ''] ?? [DOC_CLOSE.engine, r.message || ENGINE_WORDS];
    this.end(close, { code: r.code ?? 'failed', message: words });
    return true;
  }

  private async open(): Promise<boolean> {
    let r: CollabResult<'doc.open'>;
    try { r = await this.engine.request('doc.open', this.ref()); } catch (error) { this.refused(null, error); return false; }
    if (this.closed) { if (r.ok) void this.engine.request('doc.close', { ...this.ref(), editorId: r.editorId }).catch(() => undefined); return false; }
    if (this.refused(r) || !r.ok) return false;
    this.editorId = r.editorId;
    if (r.stateBytes > this.limits.maxStateBytes) { this.end(DOC_CLOSE.tooLarge, { code: 'too-large', message: 'This document is too large for the live editor; it stays shared and the folder bridge carries it.' }); return false; }
    const info: DocOpenedInfo = { epoch: r.epoch, clientId: this.readOnly ? null : r.clientId, parts: r.parts, stateBytes: r.stateBytes, sync: r.sync, writable: !this.readOnly, door: this.readOnly, deviceId: this.deviceId };
    this.send(DOC_FRAME.opened, info);
    if (!(await this.sendState(r.parts))) return false;
    const off = this.engine.listen(this.projectId, this.docId, (why) => this.hint(why));
    if (!off) { this.end(DOC_CLOSE.tooLarge, { code: 'busy', message: 'Too many documents are open in editors at once; close one and open this again.' }); return false; }
    if (this.closed) off(); else this.unlisten = off;
    return !this.closed;
  }

  /** The document's whole state, in the engine's parts (part 0 takes a fresh copy). */
  private async sendState(parts: number): Promise<boolean> {
    let total = 0;
    for (let part = 0; part < parts; part++) {
      let r: CollabResult<'doc.read'>;
      try { r = await this.engine.request('doc.read', { ...this.ref(), editorId: this.editorId!, part }); } catch (error) { this.refused(null, error); return false; }
      if (this.closed || this.refused(r) || !r.ok) return false;
      const bytes = Buffer.from(r.data, 'base64url');
      total += bytes.byteLength;
      if (total > this.limits.maxStateBytes) { this.end(DOC_CLOSE.tooLarge, { code: 'too-large', message: 'This document is too large for the live editor.' }); return false; }
      this.send(DOC_FRAME.state, { part: r.part, parts: r.parts }, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      parts = r.parts;
    }
    return true;
  }

  /** One message from the page. */
  receive(data: Uint8Array): void {
    if (this.closed) return;
    if (!this.messages.take(1) || !this.bytes.take(data.byteLength)) { this.end(1008, { code: 'too-fast', message: 'This page sent more than a live document carries; open it again.' }); return; }
    const f = readFrame(data, false);
    if (!f) return;
    switch (f.kind) {
      case DOC_FRAME.push: {
        if (this.readOnly) { this.send(DOC_FRAME.ack, { status: 'refused', code: 'read-only' } satisfies DocAckInfo); return; }
        if (f.bytes.byteLength === 0 || f.bytes.byteLength > this.limits.updateBytes) { this.send(DOC_FRAME.ack, { status: 'refused', code: 'too-large' } satisfies DocAckInfo); return; }
        if (this.queue.length >= this.limits.queuedPushes || this.queuedBytes + f.bytes.byteLength > this.limits.queuedBytes) { this.end(1008, { code: 'too-fast', message: 'This page sent changes faster than they could be taken; open it again (nothing it sent is lost).' }); return; }
        const copy = f.bytes.slice();
        this.queue.push(copy);
        this.queuedBytes += copy.byteLength;
        void this.pumpPushes();
        return;
      }
      case DOC_FRAME.aware: {
        if (f.bytes.byteLength > this.limits.awareBytes) return;
        this.aware = f.bytes.slice();
        this.scheduleAware();
        return;
      }
      case DOC_FRAME.pull: {
        if (f.bytes.byteLength === 0 || f.bytes.byteLength > this.limits.stateVectorBytes) return;
        this.nextPull = f.bytes.slice();
        void this.pumpPulls();
        return;
      }
      default:
        this.end(1003, { code: 'unknown-frame', message: 'This page sent something the live document does not know.' });
    }
  }

  private async pumpPushes(): Promise<void> {
    if (this.pushing) return;
    this.pushing = true;
    try {
      await this.opened;
      while (!this.closed && this.editorId && this.queue.length) {
        const update = this.queue.shift()!;
        this.queuedBytes -= update.byteLength;
        // a cursor waiting goes with the change (one request for both)
        const aware = this.aware;
        this.aware = null;
        let r: CollabResult<'doc.push'>;
        try { r = await this.engine.request('doc.push', { ...this.ref(), editorId: this.editorId, update: toB64url(update), ...(aware ? { awareness: toB64url(aware) } : {}) }); } catch (error) { this.refused(null, error); return; }
        if (this.refused(r) || !r.ok) return;
        if (aware) this.lastAwareAt = this.now();
        this.send(DOC_FRAME.ack, { status: r.status, code: r.code } satisfies DocAckInfo);
      }
    } finally { this.pushing = false; }
  }

  private scheduleAware(): void {
    if (this.awareTimer || this.closed) return;
    const wait = Math.max(0, this.lastAwareAt + 1000 / this.limits.awarePerSecond - this.now());
    this.awareTimer = setTimeout(() => { this.awareTimer = null; void this.flushAware(); }, wait);
    this.awareTimer.unref?.();
  }

  private async flushAware(): Promise<void> {
    await this.opened;
    const aware = this.aware;
    if (!aware || this.closed || !this.editorId) return;
    this.aware = null;
    this.lastAwareAt = this.now();
    try {
      const r = await this.engine.request('doc.push', { ...this.ref(), editorId: this.editorId, awareness: toB64url(aware) });
      this.refused(r);
    } catch (error) { this.refused(null, error); }
  }

  private async pumpPulls(): Promise<void> {
    if (this.pulling) return;
    this.pulling = true;
    try {
      await this.opened;
      while (!this.closed && this.editorId && this.nextPull) {
        const sv = this.nextPull;
        this.nextPull = null;
        let r: CollabResult<'doc.pull'>;
        try { r = await this.engine.request('doc.pull', { ...this.ref(), editorId: this.editorId, stateVector: toB64url(sv), maxBytes: this.limits.updateBytes }); } catch (error) { this.refused(null, error); return; }
        if (this.refused(r) || !r.ok) return;
        // more than one answer carries: the page is sent the whole state again (merged by Yjs, nothing doubled)
        if (r.tooLarge) {
          let o: CollabResult<'doc.read'>;
          try { o = await this.engine.request('doc.read', { ...this.ref(), editorId: this.editorId, part: 0 }); } catch (error) { this.refused(null, error); return; }
          if (this.refused(o) || !o.ok) return;
          const first = Buffer.from(o.data, 'base64url');
          this.send(DOC_FRAME.state, { part: 0, parts: o.parts }, new Uint8Array(first.buffer, first.byteOffset, first.byteLength));
          if (o.parts > 1 && !(await this.sendRestOfState(o.parts))) return;
        }
        const peers = r.awareness.filter((a) => a.deviceId !== this.deviceId);
        const info: DocPulledInfo = { epoch: r.epoch, clientId: this.readOnly ? null : r.clientId, sync: r.sync, tooLarge: r.tooLarge, peers };
        const update = r.update ? Buffer.from(r.update, 'base64url') : null;
        this.send(DOC_FRAME.pulled, info, update ? new Uint8Array(update.buffer, update.byteOffset, update.byteLength) : undefined);
      }
    } finally { this.pulling = false; }
  }

  private async sendRestOfState(parts: number): Promise<boolean> {
    for (let part = 1; part < parts; part++) {
      let r: CollabResult<'doc.read'>;
      try { r = await this.engine.request('doc.read', { ...this.ref(), editorId: this.editorId!, part }); } catch (error) { this.refused(null, error); return false; }
      if (this.closed || this.refused(r) || !r.ok) return false;
      const bytes = Buffer.from(r.data, 'base64url');
      this.send(DOC_FRAME.state, { part: r.part, parts: r.parts }, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    }
    return true;
  }

  /** The engine said the document changed: the page is told (it pulls), at most twenty times a second. */
  private hint(why: DocHint): void {
    if (this.closed) return;
    if (why === 'gone') { this.end(DOC_CLOSE.gone, { code: 'gone', message: 'This document left your list (deleted, or your access changed). Anything you typed that was not accepted is kept as a draft.' }); return; }
    this.hintDue = this.hintDue === 'record' ? 'record' : why;
    if (this.hintTimer) return;
    const wait = Math.max(0, this.lastHintAt + 1000 / this.limits.hintsPerSecond - this.now());
    this.hintTimer = setTimeout(() => {
      this.hintTimer = null;
      const due = this.hintDue;
      this.hintDue = null;
      if (!due || this.closed) return;
      this.lastHintAt = this.now();
      this.send(DOC_FRAME.changed, { why: due });
    }, wait);
    this.hintTimer.unref?.();
  }
}

/** The subprotocols a request offers (Sec-WebSocket-Protocol, comma separated, possibly in several headers). */
function offered(req: IncomingMessage): string[] {
  const raw = req.headers['sec-websocket-protocol'];
  return (Array.isArray(raw) ? raw.join(',') : raw ?? '').split(',').map((p) => p.trim()).filter(Boolean);
}

/** The document sockets of one listener (this PC's or the door's). */
export function docSockets(deps: DocSocketDeps): DocSockets {
  const limits = { ...DOC_LIVE_LIMITS, ...deps.limits };
  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.maxInbound, perMessageDeflate: false, handleProtocols: (protocols) => (protocols.has(DOC_SOCKET_PROTOCOL) ? DOC_SOCKET_PROTOCOL : false) });
  const alive = new WeakMap<WebSocket, boolean>();
  const devices = new Map<WebSocket, string>();
  const sessions = new Map<WebSocket, EditorSession>();

  const bind = (ws: WebSocket, engine: DocLiveEngine, target: { projectId: string; docId: string }, deviceId: string | undefined) => {
    ws.on('error', () => undefined);
    const session = new EditorSession({
      transport: {
        send: (bytes) => { if (ws.readyState === ws.OPEN) ws.send(bytes, { binary: true }); },
        buffered: () => ws.bufferedAmount,
        close: (code, reason) => { if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reason); },
      },
      engine, projectId: target.projectId, docId: target.docId, readOnly: deviceId !== undefined, deviceId: null, limits: deps.limits, ...(deps.now ? { now: deps.now } : {}),
    });
    sessions.set(ws, session);
    if (deviceId) devices.set(ws, deviceId);
    alive.set(ws, true);
    const release = () => { sessions.delete(ws); devices.delete(ws); session.release(); };
    ws.on('pong', () => alive.set(ws, true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!isBinary) { session.end(1003, { code: 'not-binary', message: 'The live document takes binary messages only.' }); return; }
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      session.receive(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    });
    ws.on('close', release);
    ws.on('error', release);
  };

  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) { ws.terminate(); continue; }
      alive.set(ws, false);
      ws.ping();
    }
  }, limits.heartbeatMs);
  beat.unref();

  return {
    targetOf(url) {
      const m = DOC_SOCKET_PATH.exec((url ?? '').split('?')[0] ?? '');
      return m ? { projectId: m[1]!, docId: m[2]! } : undefined;
    },
    upgrade(req, socket, head, target, admitted, refuse) {
      if (deps.stopping()) return refuse(503);
      const engine = deps.engine();
      if (!engine) return refuse(404);
      const protocols = offered(req);
      const tokens = protocols.filter((p) => p.startsWith(DOC_SOCKET_APPROVAL)).map((p) => p.slice(DOC_SOCKET_APPROVAL.length));
      if (!protocols.includes(DOC_SOCKET_PROTOCOL) || tokens.length !== 1) return refuse(400);
      if (!sameKey(tokens[0], deps.approvalToken())) return refuse(403);
      wss.handleUpgrade(req, socket, head, (ws) => bind(ws, engine, target, admitted.deviceId));
    },
    close(reason = 'Lattice Aspect is shutting down.') {
      clearInterval(beat);
      for (const [ws, s] of sessions) { s.release(); ws.close(1001, reason.slice(0, 100)); }
      wss.close();
    },
    closeDevice(deviceId) {
      for (const [ws, owner] of devices) if (owner === deviceId) { sessions.get(ws)?.release(); ws.close(1008, 'This device was revoked.'); }
    },
    get open() { return sessions.size; },
  };
}
