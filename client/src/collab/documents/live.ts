import * as Y from 'yjs';
import {
  DOC_CLOSE, DOC_FRAME, DOC_LIVE_LIMITS, DOC_SOCKET_APPROVAL, DOC_SOCKET_PROTOCOL, frameBytes, fromB64url, readFrame, toB64url,
  type DocAckInfo, type DocClosingInfo, type DocOpenedInfo, type DocPulledInfo, type DocSyncWord,
} from '@shared/collab/doc-live';

/**
 * One shared document open in the page (package 4E): a Yjs document the editor binds to, kept in step with the engine
 * over the document's socket (server/collab/doc-routes/socket.ts).
 *
 * Local typing never waits: the editor changes this Y.Doc at once, and each change is sent behind it. One push is in
 * flight at a time; changes made meanwhile are merged into one update and sent when the first is answered, so the page
 * never queues more than the service takes. Pulls work the same way: one at a time, asked when the service hints that
 * something changed, after each push is answered, and every DOC_LIVE_LIMITS.pullEveryMs while open (for cursors and
 * anything a hint missed). The engine is the authority: a change it refused is not shown as saved; the document is opened
 * again from the engine, and the refused work is the engine's draft for its author (the drafts list shows it).
 *
 * A reconnect keeps what the page has: on the same epoch its unsent changes are sent again (the engine answers a resend
 * as a duplicate); if the document was reset meanwhile (a new epoch: access changed for someone), the old text is kept
 * here for the person (`kept`) instead of being dropped, and the editor starts from the engine's state.
 *
 * Pure TypeScript with the socket passed in, so tests drive it with Node's own WebSocket client.
 */

export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type LiveStatus = 'connecting' | 'loading' | 'live' | 'reconnecting' | 'closed';

export interface PeerCursor { deviceId: string; anchor: Y.RelativePosition | null; head: Y.RelativePosition | null }

export interface LiveState {
  status: LiveStatus;
  /** The engine's save state for this document, as of the last answer. */
  sync: DocSyncWord | null;
  /** Changes made here the engine has not answered yet. */
  unsent: number;
  /** Whether this page may change the text now (a writer and not through the remote door). */
  writable: boolean;
  door: boolean;
  /** The words to show when it closed or something was refused; null otherwise. */
  message: string | null;
  /** Why it closed for good (taken over, gone, refused, too large): it does not reconnect by itself. */
  closedFor: string | null;
  /** Bumps when the Y.Doc is replaced: the editor rebinds. */
  generation: number;
  peers: PeerCursor[];
  /** Text this page had that could not be sent after the document was reset (shown for the person to copy). */
  kept: string | null;
  /** When the next reconnect is tried, while reconnecting. */
  retryAt: number | null;
}

/** Origin of what came from the engine: never sent back. */
export const ENGINE_ORIGIN = Symbol('engine');

const FINAL: ReadonlySet<number> = new Set([DOC_CLOSE.takenOver, DOC_CLOSE.gone, DOC_CLOSE.refused, DOC_CLOSE.tooLarge, 1008, 1003]);

export interface LiveOptions {
  projectId: string;
  docId: string;
  /** Opens the socket (the page passes `new WebSocket`; tests a Node client). */
  open(url: string, protocols: string[]): SocketLike;
  /** This start's approval token. */
  token(): Promise<string>;
  /** The page's origin as ws(s)://host:port. */
  base: string;
  pullEveryMs?: number;
  /** Retry delays after a connection drops, in milliseconds. */
  backoffMs?: readonly number[];
}

const enc = new TextEncoder(), dec = new TextDecoder();

/** A cursor as the page sends it: its anchor and head as Yjs relative positions (opaque to the service and engine). */
export function encodeCursor(doc: Y.Doc, text: Y.Text, sel: { anchor: number; head: number } | null): Uint8Array {
  if (!sel) return enc.encode(JSON.stringify({ v: 1 }));
  const rel = (i: number) => toB64url(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, Math.max(0, Math.min(i, text.length)))));
  return enc.encode(JSON.stringify({ v: 1, a: rel(sel.anchor), h: rel(sel.head) }));
}

export function decodeCursor(deviceId: string, data: string): PeerCursor | null {
  const bytes = fromB64url(data);
  if (!bytes || bytes.byteLength > DOC_LIVE_LIMITS.awareBytes) return null;
  try {
    const v = JSON.parse(dec.decode(bytes)) as { v?: number; a?: unknown; h?: unknown };
    if (v?.v !== 1) return null;
    const rel = (s: unknown) => { if (typeof s !== 'string') return null; const b = fromB64url(s); if (!b) return null; try { return Y.decodeRelativePosition(b); } catch { return null; } };
    return { deviceId, anchor: rel(v.a), head: rel(v.h) };
  } catch { return null; }
}

export class LiveDoc {
  doc: Y.Doc;
  text: Y.Text;
  private readonly o: LiveOptions;
  private st: LiveState;
  private readonly listeners = new Set<(s: LiveState) => void>();
  private ws: SocketLike | null = null;
  private epoch: number | null = null;
  private parts: Uint8Array[] = [];
  private partsWanted = 0;
  private inflight: Uint8Array | null = null;
  private pending: Uint8Array | null = null;
  private pulling = false;
  private pullAgain = false;
  private pullTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private destroyed = false;
  private cursor: Uint8Array | null = null;
  private cursorTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCursorAt = 0;
  private unbindDoc: (() => void) | null = null;
  /** Edits refused by the rate limit are sent again after a short wait. */
  private resendTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(o: LiveOptions) {
    this.o = o;
    this.doc = new Y.Doc();
    this.text = this.doc.getText('text');
    this.st = { status: 'connecting', sync: null, unsent: 0, writable: false, door: false, message: null, closedFor: null, generation: 0, peers: [], kept: null, retryAt: null };
    this.bindDoc();
    void this.connect();
  }

  get state(): LiveState { return this.st; }

  subscribe(fn: (s: LiveState) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private set(patch: Partial<LiveState>): void {
    this.st = { ...this.st, ...patch, unsent: (this.inflight ? 1 : 0) + (this.pending ? 1 : 0) };
    for (const fn of [...this.listeners]) { try { fn(this.st); } catch { /* one reader's problem */ } }
  }

  private bindDoc(): void {
    this.unbindDoc?.();
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === ENGINE_ORIGIN || this.destroyed) return;
      this.queue(update);
    };
    this.doc.on('update', onUpdate);
    const doc = this.doc;
    this.unbindDoc = () => doc.off('update', onUpdate);
  }

  /** A fresh Y.Doc (a new epoch, or after a refusal): the editor rebinds to it. */
  private replaceDoc(): void {
    this.unbindDoc?.();
    this.doc.destroy();
    this.doc = new Y.Doc();
    this.text = this.doc.getText('text');
    this.inflight = null;
    this.pending = null;
    this.bindDoc();
    this.set({ generation: this.st.generation + 1, peers: [] });
  }

  // ---------------------------------------------------------------- the socket

  private async connect(): Promise<void> {
    if (this.destroyed) return;
    let token: string;
    try { token = await this.o.token(); } catch { this.scheduleRetry('The page could not reach Lattice Aspect.'); return; }
    if (this.destroyed) return;
    const url = `${this.o.base}/api/collab/projects/${encodeURIComponent(this.o.projectId)}/docs/${encodeURIComponent(this.o.docId)}/live`;
    let ws: SocketLike;
    try { ws = this.o.open(url, [DOC_SOCKET_PROTOCOL, `${DOC_SOCKET_APPROVAL}${token}`]); } catch { this.scheduleRetry('The live connection could not be opened.'); return; }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.parts = [];
    this.partsWanted = 0;
    this.set({ status: this.st.status === 'reconnecting' ? 'reconnecting' : 'connecting', retryAt: null });
    ws.onmessage = (ev) => { if (this.ws === ws) this.onMessage(ev.data); };
    ws.onclose = (ev) => { if (this.ws === ws) this.onClose(ev.code); };
    ws.onerror = () => undefined;
  }

  private onClose(code: number): void {
    this.ws = null;
    this.stopPulling();
    this.pulling = false;
    if (this.destroyed) return;
    if (FINAL.has(code)) { this.set({ status: 'closed', closedFor: this.st.closedFor ?? String(code), peers: [] }); return; }
    this.scheduleRetry(this.st.message);
  }

  private scheduleRetry(message: string | null): void {
    if (this.destroyed || this.retryTimer) return;
    const steps = this.o.backoffMs ?? [500, 1000, 2000, 4000, 8000, 15000];
    const wait = steps[Math.min(this.attempt, steps.length - 1)]!;
    this.attempt++;
    this.set({ status: 'reconnecting', message, retryAt: Date.now() + wait, peers: [] });
    this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.connect(); }, wait);
  }

  /** Try again now (the person pressed Retry, or a view that was taken over opens again here). */
  retry(): void {
    if (this.destroyed) return;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.attempt = 0;
    try { this.ws?.close(1000, 'retry'); } catch { /* gone */ }
    this.ws = null;
    this.set({ status: 'connecting', closedFor: null, message: null });
    void this.connect();
  }

  private send(kind: number, bytes: Uint8Array): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return false;
    ws.send(frameBytes(kind as never, bytes));
    return true;
  }

  private onMessage(data: unknown): void {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!bytes) return;
    const f = readFrame(bytes, true);
    if (!f) return;
    switch (f.kind) {
      case DOC_FRAME.opened: return this.onOpened(f.json as DocOpenedInfo);
      case DOC_FRAME.state: return this.onState(f.json as { part: number; parts: number }, f.bytes);
      case DOC_FRAME.pulled: return this.onPulled(f.json as DocPulledInfo, f.bytes);
      case DOC_FRAME.ack: return this.onAck(f.json as DocAckInfo);
      case DOC_FRAME.changed: this.pull(); return;
      case DOC_FRAME.closing: { const c = f.json as DocClosingInfo; this.set({ message: c.message, closedFor: c.code }); return; }
      default: return;
    }
  }

  private onOpened(info: DocOpenedInfo): void {
    this.attempt = 0;
    const sameEpoch = this.epoch === info.epoch;
    if (this.epoch !== null && !sameEpoch) {
      // the document was reset meanwhile: what this page had is kept for the person, never merged into the new epoch
      const mine = this.inflight || this.pending ? this.text.toString() : null;
      this.replaceDoc();
      if (mine !== null) this.set({ kept: mine });
    }
    this.epoch = info.epoch;
    if (info.clientId !== null) this.doc.clientID = info.clientId;
    this.parts = [];
    this.partsWanted = info.parts;
    this.set({ status: 'loading', sync: info.sync, writable: info.clientId !== null && info.writable, door: info.door, message: null, closedFor: null });
  }

  private onState(meta: { part: number; parts: number }, bytes: Uint8Array): void {
    if (meta.part === 0) this.parts = [];
    this.parts[meta.part] = bytes.slice();
    this.partsWanted = meta.parts;
    if (this.parts.filter(Boolean).length < meta.parts) return;
    const total = this.parts.reduce((n, p) => n + p.byteLength, 0), all = new Uint8Array(total);
    let at = 0;
    for (const p of this.parts) { all.set(p, at); at += p.byteLength; }
    this.parts = [];
    try { Y.applyUpdate(this.doc, all, ENGINE_ORIGIN); } catch { this.set({ message: 'The document\'s state could not be read; opening it again.' }); this.reopen(); return; }
    const first = this.st.status !== 'live';
    this.set({ status: 'live' });
    if (first) {
      // a reconnect on the same epoch: what was not answered is sent again (a resend is answered as a duplicate)
      const unsent = this.inflight && this.pending ? Y.mergeUpdates([this.inflight, this.pending]) : this.inflight ?? this.pending;
      this.inflight = null;
      this.pending = null;
      if (unsent) this.queue(unsent);
      this.startPulling();
      this.pull();
      if (this.cursor) this.flushCursor();
    }
  }

  private onPulled(info: DocPulledInfo, update: Uint8Array): void {
    this.pulling = false;
    if (this.epoch !== null && info.epoch !== this.epoch) { this.reopen(); return; }
    if (update.byteLength) { try { Y.applyUpdate(this.doc, update, ENGINE_ORIGIN); } catch { this.reopen(); return; } }
    const patch: Partial<LiveState> = { sync: info.sync, peers: info.peers.map((p) => decodeCursor(p.deviceId, p.data)).filter((p): p is PeerCursor => !!p) };
    // a writer given meanwhile (the host was reachable again): the page may edit from now on
    if (info.clientId !== null && !this.st.writable && !this.st.door) { this.doc.clientID = info.clientId; patch.writable = true; }
    this.set(patch);
    if (this.pullAgain) { this.pullAgain = false; this.pull(); }
  }

  private onAck(ack: DocAckInfo): void {
    const sent = this.inflight;
    this.inflight = null;
    if (ack.status === 'refused' && ack.code === 'rate-limited' && sent) {
      // the host's rate limit: the same change again after a short wait (it merges with anything typed meanwhile)
      this.pending = this.pending ? Y.mergeUpdates([sent, this.pending]) : sent;
      this.set({});
      if (!this.resendTimer) this.resendTimer = setTimeout(() => { this.resendTimer = null; this.flush(); }, 1000);
      return;
    }
    if (ack.status === 'rejected' || ack.status === 'refused') {
      const words = ack.code === 'read-only' ? 'This document is read-only here.' : 'Your last change was not accepted by the engine. It is kept as a draft for you (Drafts below), and the document is opened again as the project holds it.';
      this.set({ message: words });
      if (ack.code !== 'read-only') this.reopen();
      return;
    }
    this.set({});
    this.flush();
    this.pull();
  }

  /** Opens the document again from the engine, with a fresh Y.Doc. */
  private reopen(): void {
    // anything typed after the refused change is not dropped: its text is kept for the person
    const mine = this.pending ? this.text.toString() : null;
    this.epoch = null;
    this.replaceDoc();
    if (mine !== null) this.set({ kept: mine });
    try { this.ws?.close(1000, 'reopen'); } catch { /* gone */ }
    this.ws = null;
    this.stopPulling();
    this.pulling = false;
    if (!this.destroyed) void this.connect();
  }

  // ---------------------------------------------------------------- sending

  private queue(update: Uint8Array): void {
    this.pending = this.pending ? Y.mergeUpdates([this.pending, update]) : update;
    this.set({});
    this.flush();
  }

  private flush(): void {
    if (this.inflight || !this.pending || this.st.status !== 'live') return;
    // a merged update past one push's bound: sent in its parts (each change is bounded by the editor's own filter)
    if (this.pending.byteLength > DOC_LIVE_LIMITS.updateBytes) { this.set({ message: 'A change was too large to send in one piece. It was not sent, and the text it held is kept below. Paste less at a time.' }); this.reopen(); return; }
    const next = this.pending;
    this.pending = null;
    if (this.send(DOC_FRAME.push, next)) this.inflight = next;
    else this.pending = next;
    this.set({});
  }

  private pull(): void {
    if (this.st.status !== 'live') return;
    if (this.pulling) { this.pullAgain = true; return; }
    if (this.send(DOC_FRAME.pull, Y.encodeStateVector(this.doc))) this.pulling = true;
  }

  private startPulling(): void {
    this.stopPulling();
    this.pullTimer = setInterval(() => this.pull(), this.o.pullEveryMs ?? DOC_LIVE_LIMITS.pullEveryMs);
  }

  private stopPulling(): void {
    if (this.pullTimer) { clearInterval(this.pullTimer); this.pullTimer = null; }
  }

  /** This page's selection, passed on to the others (at most ten times a second; the newest wins). */
  setCursor(sel: { anchor: number; head: number } | null): void {
    this.cursor = encodeCursor(this.doc, this.text, sel);
    if (this.cursorTimer) return;
    const wait = Math.max(0, this.lastCursorAt + 1000 / DOC_LIVE_LIMITS.awarePerSecond - Date.now());
    this.cursorTimer = setTimeout(() => { this.cursorTimer = null; this.flushCursor(); }, wait);
  }

  private flushCursor(): void {
    if (!this.cursor) return;
    if (this.send(DOC_FRAME.aware, this.cursor)) this.lastCursorAt = Date.now();
  }

  /** The person copied the kept text, or dismissed it. */
  dropKept(): void { this.set({ kept: null }); }
  dismissMessage(): void { this.set({ message: null }); }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopPulling();
    for (const t of [this.retryTimer, this.cursorTimer, this.resendTimer]) if (t) clearTimeout(t);
    try { this.ws?.close(1000, 'closed'); } catch { /* gone */ }
    this.ws = null;
    this.unbindDoc?.();
    this.listeners.clear();
  }
}
