import { TALK_MAX_FRAME_SAMPLES, type TalkCutReason } from '../../../shared/voice-talk.js';
import type { TalkPieces } from '../../../shared/voice.js';
import { createDeliveryParser, engineText, FALLBACK_DELIVERY, type CueStyle, type Delivery, type DeliveryParser } from './delivery.js';
import { createSplitter, FIRST_PIECE_MIN_WORDS, MIN_PIECE_WORDS, START_EARLY, type PieceKind, type Splitter } from './splitter.js';
import type { SpeechEngine } from './types.js';

/**
 * Voice talk's mouth (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package E; ported from the speaking, queueing,
 * acknowledgement, warm-up and interrupt parts of the proof's bench/talk/talk-server.mjs). It turns the brain's streamed
 * reply into speech through whatever SpeechEngine it is given and hands the audio out in order:
 *
 * - The reply's delivery line is taken off before anything is spoken or shown (delivery.ts) and reported; the rest is
 *   split into pieces (splitter.ts), each sent to the engine with the delivery and the brain's cues in the engine's form.
 * - One piece at a time goes to the engine; its PCM is handed out as it arrives, numbered and with its own sample rate
 *   (engines differ: 24 kHz and 44.1 kHz were both seen), so the next piece is made while the page plays the last. When
 *   the page's playback ends is estimated from what was sent, and corrected by the page's `played` messages.
 * - A cut (the owner started speaking, interrupted, muted, or the call ended) stops at once: the engine's piece is
 *   aborted, the queue and the unsent pieces dropped, and nothing of a cut reply is handed out afterwards, even a chunk the
 *   engine sends late. The cut says what was heard, so the transcript can mark the reply as cut.
 * - Three acknowledgement clips are made once per call in the chosen voice; one is played at once when the brain goes to
 *   a tool before it has said anything. A throwaway warm-up request keeps the engine quick before a turn.
 *
 * It never speaks the delivery line, starts no process and reaches nothing but the engine it is given. The guard against
 * near-silent audio is the engine's (speech/guard.ts wraps a local engine); the socket and the call are the session's.
 *
 * Two delivery settings reach it (2026-11-18, Settings › Voice talk for speech.cpp; read at the call's start):
 * - `cues: false` (acting cues off): no cue reaches the engine, as for an engine that takes none (CUE_FORMS.none): no
 *   delivery cue before a piece, the brain's (laugh) and (sigh) dropped, the acknowledgement clips and warm-up said plainly.
 *   The brain is then not asked for a delivery line (brain/system.ts), so one is shown beside the reply only if the brain
 *   wrote one anyway, marked not applied; the fallback is never shown.
 * - `pieces: 'longer'`: after the first piece, sentences are held and spoken several to a request (splitter.ts). They are
 *   let go early when the brain goes to a tool, and when the voice would otherwise run dry: once nothing is being made or
 *   queued and the page's playback is estimated to end within HOLD_LEAD_MS (checkHeld), so holding never adds a silence
 *   the sentence-by-sentence way would not have. A cut counts a piece heard in part as heard, as before, and a longer piece
 *   holds more of the reply, so "what was heard" is coarser with it.
 * - `pieces: 'whole'` (whole thoughts, 2026-11-18): as longer pieces, but no clause cut and no piece under MIN_PIECE_WORDS
 *   words except the reply's last; a short held piece is let go at a tool call, never only because the voice would run
 *   dry. The first sound waits for the first MIN_PIECE_WORDS words. The acknowledgement clips are kept: they are whole
 *   sentences now in every mode.
 */

/** The acknowledgement clips (the proof's aid 2): made once per call, one played when the brain goes to a tool first. */
export const USE_ACK = true;
// whole sentences, not clipped fragments (2026-11-18, the owner: "short phrases sound stiff"; the voice's own note asked for a
// relaxed full sentence over a quick fragment): before, 'One sec.', 'Let me check.' and 'On it.'. No commas, so the quiet
// that trims a clip never falls inside one.
export const ACK_LINES = ['Give me a second while I check that.', 'Let me take a quick look at that for you.', 'Hang on while I pull that up.'] as const;
/** How the acknowledgement clips are said. */
export const ACK_DELIVERY = 'Friendly and relaxed, a quick neutral aside at an easy pace.';
/** A clip keeps its speech: from ACK_PAD_MS before the first sound above ACK_SOUND_LEVEL (about -40 dBFS) to ACK_PAD_MS
 * after it, where the speech ends at the first ACK_QUIET_MS of quiet (a breath or click after that is dropped). */
export const ACK_SOUND_LEVEL = 330;
export const ACK_PAD_MS = 40;
export const ACK_QUIET_MS = 400;
/** The warm-up: a throwaway request, stopped at its first chunk, when a turn starts and at a tool call before any text
 * (measured in the proof: a first chunk about 300 ms after 2 s idle, about 155 ms within 1.3 s of any request). */
export const WARM_VOICE = true;
export const WARM_TEXT = 'Okay.';
/** After the estimated end of playback the voice counts as finished this much later. */
export const PLAYBACK_TAIL_MS = 200;
/** Longer pieces: held sentences are let go when the page's playback is estimated to end within this, with nothing being
 * made or queued (speech.cpp's first audio came 0.11 to 0.3 s after a request in the proof). */
export const HOLD_LEAD_MS = 300;
/** Characters of an engine's error kept in the message reported. */
const MAX_ERROR = 300;

export interface MouthOutput {
  /** One frame of speech for the page, in order: 16-bit little-endian mono PCM at `rate`, numbered from 0 for the call
   * (the socket frame's sequence). At most TALK_MAX_FRAME_SAMPLES samples. */
  audio(pcm: Buffer, rate: number, seq: number): void;
  /** A reply's delivery, once known: shown small beside the reply; `applied` when the engine uses it. */
  delivery(replyId: string, delivery: Delivery, applied: boolean): void;
  /** A piece could not be spoken (the next one still is), in plain words. */
  error(message: string): void;
  /** The voice started or stopped speaking (sent, queued, or estimated to be still playing on the page). */
  speaking?(speaking: boolean): void;
  /** Words in a spoken piece that fell back to letter-by-letter spelling (in-memory call activity only, V10). */
  spelled?(words: string[], piece: string): void;
}

export interface MouthOptions {
  engine: SpeechEngine;
  /** The voice every piece is said in (SpeechVoice.id). */
  voice: string;
  /** Passed to every request (speech.cpp keeps its speaker with the same seed). */
  seed?: number;
  out: MouthOutput;
  /** Milliseconds, monotonic; performance.now() when left out. */
  now?: () => number;
  /** Applied to each piece once the reply is split, before it is spoken (secrets redacted again, package G2). */
  scrub?: (text: string) => string;
  /** Acting cues (default on): off sends the engine no cue at all and shows only a delivery line the brain wrote. */
  cues?: boolean;
  /** How much is spoken in one piece (default 'sentences'). */
  pieces?: TalkPieces;
}

/** What a reply was when it was cut. */
export interface MouthReplyCut {
  replyId: string;
  /** The pieces the owner heard, at least in part, in order (the acknowledgement clip left out). */
  heardText: string;
  /** About how much of the reply's audio was played before the cut (acknowledgement included). */
  heardMs: number;
  /** What was never heard: pieces handed out but not played, the piece being made, the queue, the unsent text. */
  unsaidText: string;
}

export interface MouthCut {
  reason: TalkCutReason;
  /** The first speech frame the page must drop (the socket's `cut` message): everything after what it said it played. */
  fromSeq: number;
  /** The replies that were cut (none when nothing was being said or waiting to be). */
  replies: MouthReplyCut[];
}

export interface MouthReplyResult {
  replyId: string;
  /** What may be shown: the reply without its delivery line. */
  text: string;
  delivery: Delivery | null;
  /** Set when the reply was cut before it was all handed out. */
  cut: boolean;
  /** Pieces that failed, in plain words. */
  errors: string[];
}

/** One reply as the session feeds it: hand the brain's handlers to text() and tool(), then end(). */
export interface MouthReply {
  readonly id: string;
  /** One delta of the brain's text; returns what may be shown now (the delivery line taken off), possibly ''. '' once cut. */
  text(delta: string): string;
  /** The brain began a tool call: the acknowledgement clip and the warm-up, when nothing has been said yet. */
  tool(name: string): void;
  /** The brain's reply is complete; returns the rest that may be shown. */
  end(): string;
  /**
   * The reply's request was withdrawn or cancelled (2026-11-20): what the mouth still holds of it (an open delivery
   * bracket, a sentence not finished yet or held for a longer piece) is dropped unsaid and never shown, and the reply ends
   * after the pieces already given to the voice, which still play (cancelling is not Stop talking). In place of end().
   */
  drop(): void;
  /** Resolves once every piece has been handed out, or when the reply is cut. */
  readonly done: Promise<MouthReplyResult>;
  /**
   * True once the page has reported (its `played` messages, never the estimate) that the reply's last frame was played;
   * false when it was cut or the call ended before that, or it gave no audio. Pending while the page has not said.
   */
  readonly played: Promise<boolean>;
  readonly delivery: Delivery | null;
  readonly cut: boolean;
  /** The acknowledgement clip played for this reply, if one was. */
  readonly ack: string | null;
}

interface Piece { text: string; kind: PieceKind | 'ack'; frames: Frame[]; spoken: boolean }
interface Frame { seq: number; ms: number; startAt: number; endAt: number; played: boolean }
interface Clip { text: string; pcm: Buffer; rate: number }

interface ReplyState {
  id: string;
  parser: DeliveryParser;
  splitter: Splitter;
  delivery: Delivery | null;
  shown: string;
  sawText: boolean;
  ack: string | null;
  ended: boolean;
  handedOut: boolean;
  cut: boolean;
  pieces: Piece[];
  unsent: string[];
  errors: string[];
  resolve: (r: MouthReplyResult) => void;
  /** The last frame handed out for this reply (-1: none yet). */
  lastSeq: number;
  /** Settles `played` (once). */
  settlePlayed: (played: boolean) => void;
}

type QueueItem = { reply: ReplyState; text: string; kind: PieceKind } | { reply: ReplyState; end: true };

/** An acknowledgement clip's speech, trimmed of the quiet before and after it (s16le in and out). */
export function trimSilence(pcm: Buffer, rate: number): Buffer {
  const n = Math.floor(pcm.length / 2), pad = Math.round(rate * ACK_PAD_MS / 1000), quiet = Math.round(rate * ACK_QUIET_MS / 1000);
  let a = 0;
  while (a < n && Math.abs(pcm.readInt16LE(a * 2)) < ACK_SOUND_LEVEL) a++;
  if (a >= n) return pcm;
  let last = a;
  for (let i = a; i < n; i++) { if (Math.abs(pcm.readInt16LE(i * 2)) >= ACK_SOUND_LEVEL) last = i; else if (i - last >= quiet) break; }
  return Buffer.from(pcm.subarray(Math.max(0, a - pad) * 2, Math.min(n, last + 1 + pad) * 2));
}

const message = (e: unknown) => String((e as Error)?.message || e).replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR);

export class Mouth {
  private readonly engine: SpeechEngine;
  private readonly voice: string;
  private readonly seed: number | undefined;
  private readonly out: MouthOutput;
  private readonly now: () => number;
  private readonly scrub: (text: string) => string;
  /** How cues reach the engine: its own way, or none when acting cues are off. */
  private readonly style: CueStyle;
  /** Acting cues were turned off for this call. */
  private readonly cuesOff: boolean;
  /** Longer pieces after the first (longer pieces and whole thoughts). */
  private readonly group: boolean;
  /** Whole thoughts: no clause cut, and no piece under MIN_PIECE_WORDS words but the last. */
  private readonly whole: boolean;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: QueueItem[] = [];
  private running = false;
  /** The piece the engine is making: its abort and its reply. */
  private current: { ac: AbortController; reply: ReplyState; wake: () => void } | null = null;
  private warming: Promise<void> | null = null;
  private warmAbort: AbortController | null = null;
  private preparing: Promise<unknown> | null = null;
  private prepareAbort: AbortController | null = null;
  private prepared = false;
  private clips: Clip[] = [];
  private nextClip = 0;
  /** Replies that may still be cut: open, queued, being said, or with audio still estimated to be playing. */
  private live: ReplyState[] = [];
  /** Frames sent and not yet known to be played, oldest first; their times are the playback estimate. */
  private unplayed: Frame[] = [];
  /** Replies handed out whose last frame the page has not yet reported played: `played` settles for them later. */
  private awaitingPlay: ReplyState[] = [];
  private seq = 0;
  private lastPlayed = -1;
  /** When the page's playback is estimated to end (-Infinity: nothing sent, or a cut emptied the page's queue). */
  private playEnd = -Infinity;
  /** A byte of a sample split between two chunks of one piece. */
  private oddByte: { piece: Piece; byte: number } | null = null;
  private speakingSent = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(o: MouthOptions) {
    this.engine = o.engine;
    this.voice = o.voice;
    this.seed = o.seed;
    this.out = o.out;
    this.now = o.now ?? (() => performance.now());
    this.scrub = o.scrub ?? ((t) => t);
    this.cuesOff = o.cues === false;
    this.style = this.cuesOff ? 'none' : this.engine.cues;
    this.group = o.pieces === 'longer' || o.pieces === 'whole';
    this.whole = o.pieces === 'whole';
  }

  /** Whether the engine applies a delivery (shown to the owner either way). */
  get applied(): boolean { return this.style !== 'none'; }

  /** The voice is busy: a piece being made or queued, or audio estimated to be still playing on the page. */
  get speaking(): boolean { return this.running || this.queue.length > 0 || this.now() < this.playEnd + PLAYBACK_TAIL_MS; }

  /** The acknowledgement clips ready to play. */
  get acks(): string[] { return this.clips.map((c) => c.text); }

  /**
   * Makes the acknowledgement clips, once per call, in the call's voice (call it when the call starts). A line the engine
   * could not say is left out and named in `failed`; replies wait for this to finish before they are spoken.
   */
  prepare(): Promise<{ made: string[]; failed: Array<{ line: string; message: string }> }> {
    if (this.prepared || this.closed || !USE_ACK) return (this.preparing ?? Promise.resolve()).then(() => ({ made: this.acks, failed: [] }));
    this.prepared = true;
    const ac = new AbortController();
    this.prepareAbort = ac;
    const work = (async () => {
      const failed: Array<{ line: string; message: string }> = [];
      for (const line of ACK_LINES) {
        if (ac.signal.aborted) break;
        const parts: Buffer[] = [];
        let rate = 0;
        try {
          const r = await this.engine.speak(this.request(engineText(line, ACK_DELIVERY, this.style), ACK_DELIVERY), (pcm, at) => { if (!ac.signal.aborted) { parts.push(Buffer.from(pcm)); rate = at; } }, ac.signal);
          if (r.aborted || ac.signal.aborted) break;
          const pcm = trimSilence(Buffer.concat(parts), rate || r.rate);
          if (pcm.length >= 2) this.clips.push({ text: line, pcm, rate: rate || r.rate });
          else failed.push({ line, message: 'the voice gave no audio' });
        } catch (e) {
          if (ac.signal.aborted) break;
          failed.push({ line, message: message(e) });
        }
      }
      return { made: this.acks, failed };
    })();
    this.preparing = work.finally(() => { this.preparing = null; this.prepareAbort = null; });
    return work;
  }

  /** A throwaway request, stopped at its first chunk, so the engine answers the next piece quickly. Only when idle. */
  warm(): void {
    if (!WARM_VOICE || this.closed || this.running || this.queue.length || this.warming || this.preparing) return;
    const ac = new AbortController();
    this.warmAbort = ac;
    this.warming = this.engine.speak(this.request(engineText(WARM_TEXT, FALLBACK_DELIVERY, this.style), FALLBACK_DELIVERY), () => ac.abort(), ac.signal)
      .then(() => undefined, () => undefined)
      .finally(() => { this.warming = null; this.warmAbort = null; });
  }

  /** Starts a reply; `id` is its transcript line's id (the socket's `delivery` and `transcript` messages name it). */
  reply(id: string): MouthReply {
    let resolve!: (r: MouthReplyResult) => void, playedResolve!: (played: boolean) => void;
    const done = new Promise<MouthReplyResult>((r) => { resolve = r; });
    const played = new Promise<boolean>((r) => { playedResolve = r; });
    let settled = false;
    const r: ReplyState = {
      id, parser: createDeliveryParser(), splitter: createSplitter({ early: START_EARLY && !this.whole, minFirstWords: FIRST_PIECE_MIN_WORDS, group: this.group, minWords: this.whole ? MIN_PIECE_WORDS : 0, onPiece: (text, kind) => this.enqueue(r, text, kind) }),
      delivery: null, shown: '', sawText: false, ack: null, ended: false, handedOut: false, cut: false, pieces: [], unsent: [], errors: [], resolve,
      lastSeq: -1, settlePlayed: (p) => { if (!settled) { settled = true; playedResolve(p); } },
    };
    if (this.closed) this.finish(r, true);
    else this.live.push(r);
    const view = (shown: string) => {
      if (!r.delivery && r.parser.decided && r.parser.result) {
        r.delivery = r.parser.result;
        // with acting cues off the brain was not asked for a line: only one it wrote anyway is shown, never the fallback
        if (!this.cuesOff || r.delivery.source === 'brain') this.out.delivery(r.id, r.delivery, this.applied);
      }
      if (shown) { r.sawText = true; r.shown += shown; r.splitter.push(shown); if (r.splitter.held) this.checkHeld(); }
      return shown;
    };
    return {
      id,
      text: (delta) => (r.cut || r.ended ? '' : view(r.parser.push(delta))),
      tool: () => {
        // longer pieces: what was held is said now, not after the tool has run
        if (!r.cut && !r.ended && r.splitter.held) r.splitter.release();
        if (r.cut || r.ended || r.sawText) return;
        this.warm();
        if (r.ack === null) this.playAck(r);
      },
      end: () => {
        if (r.cut || r.ended) return '';
        const rest = view(r.parser.flush());
        r.ended = true;
        r.splitter.flush();
        this.queue.push({ reply: r, end: true });
        this.kick();
        return rest;
      },
      drop: () => {
        if (r.cut || r.ended) return;
        r.ended = true;
        // the parser and the splitter are not flushed: what they hold is never said. Pieces already queued go first.
        if (this.current?.reply === r || this.queue.some((i) => i.reply === r)) { this.queue.push({ reply: r, end: true }); this.kick(); }
        else { this.finish(r, false); this.notify(); }
      },
      done,
      played,
      get delivery() { return r.delivery; },
      get cut() { return r.cut; },
      get ack() { return r.ack; },
    };
  }

  /**
   * The page's `played` message: every frame up to `seq` has been played; `drained` when nothing is left queued there.
   * Frames sent after `seq` may still be on their way, so they stay to be played whatever `drained` says; the estimate
   * starts again from now with what is left.
   */
  played(m: { seq: number; drained: boolean }): void {
    if (this.closed) return;
    if (m.seq > this.lastPlayed && m.seq < this.seq) this.lastPlayed = m.seq;
    for (const r of this.live) for (const p of r.pieces) for (const f of p.frames) if (f.seq <= this.lastPlayed) f.played = true;
    while (this.unplayed[0] && this.unplayed[0].seq <= this.lastPlayed) this.unplayed.shift();
    let t = this.now();
    for (const f of this.unplayed) { f.startAt = t; t += f.ms; f.endAt = t; }
    this.playEnd = this.unplayed.length ? t : Math.min(this.playEnd, this.now());
    this.awaitingPlay = this.awaitingPlay.filter((r) => { if (r.lastSeq > this.lastPlayed) return true; r.settlePlayed(true); return false; });
    this.prune();
    this.notify();
  }

  /**
   * Stops speaking at once: the engine's piece is aborted, the queue and every unsent piece dropped, and nothing of a cut
   * reply is handed out afterwards. Says what each cut reply had said and where the page must drop its queue.
   */
  cut(reason: TalkCutReason): MouthCut {
    const now = this.now();
    this.prune();
    const replies: MouthReplyCut[] = [];
    for (const r of this.live) {
      const heard: string[] = [], unsaid: string[] = [];
      let heardMs = 0;
      for (const p of r.pieces) {
        let ms = 0;
        for (const f of p.frames) ms += f.played ? f.ms : Math.max(0, Math.min(f.ms, now - f.startAt));
        heardMs += ms;
        if (p.kind === 'ack') continue;
        (ms > 0 ? heard : unsaid).push(p.text);
      }
      for (const item of this.queue) if (item.reply === r && 'text' in item) unsaid.push(item.text);
      if (r.splitter.held) unsaid.push(this.scrub(r.splitter.heldText));
      unsaid.push(...r.unsent);
      replies.push({ replyId: r.id, heardText: heard.join(' '), heardMs: Math.round(heardMs), unsaidText: unsaid.join(' ') });
      r.cut = true;
      this.finish(r, true);
    }
    this.live = [];
    this.queue = [];
    // the page drops everything after what it said it played: a reply not yet reported played never will be
    for (const r of this.awaitingPlay) r.settlePlayed(r.lastSeq >= 0 && r.lastSeq <= this.lastPlayed);
    this.awaitingPlay = [];
    if (this.current) { this.current.ac.abort(); this.current.wake(); }
    this.oddByte = null;
    this.unplayed = [];
    this.playEnd = -Infinity; // the page drops its queue and stops playing
    this.notify();
    return { reason, fromSeq: this.lastPlayed + 1, replies };
  }

  /** The call ended: cut whatever is going on, stop the warm-up and the clips being made. Nothing is handed out after. */
  close(reason: TalkCutReason = 'ended'): MouthCut {
    const c = this.cut(reason);
    this.closed = true;
    this.warmAbort?.abort();
    this.prepareAbort?.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    if (this.speakingSent) { this.speakingSent = false; this.out.speaking?.(false); }
    return c;
  }

  // ---------------------------------------------------------------- inside

  /** One request. An engine that takes the delivery as an instruction ('instructions') is handed it in `delivery`; every
   * other gets it in the text already (engineText) or not at all. */
  private request(text: string, delivery?: string) {
    return { text, voice: this.voice, ...(this.seed === undefined ? {} : { seed: this.seed }), ...(this.style === 'instructions' && delivery ? { delivery } : {}) };
  }

  private enqueue(r: ReplyState, piece: string, kind: PieceKind) {
    const text = this.scrub(piece);
    if (r.cut) { r.unsent.push(text); return; }
    this.queue.push({ reply: r, text, kind });
    this.kick();
  }

  private kick() {
    if (!this.running && !this.closed) void this.work();
    this.notify();
  }

  private playAck(r: ReplyState) {
    if (!USE_ACK || !this.clips.length || this.speaking) return;
    const clip = this.clips[this.nextClip++ % this.clips.length]!;
    r.ack = clip.text;
    const piece: Piece = { text: clip.text, kind: 'ack', frames: [], spoken: false };
    r.pieces.push(piece);
    this.send(r, piece, clip.pcm, clip.rate);
  }

  private async work() {
    this.running = true;
    this.notify();
    while (this.queue.length && !this.closed) {
      if (this.preparing) { await this.preparing.catch(() => undefined); continue; }
      if (this.warming) { this.warmAbort?.abort(); await this.warming; continue; }
      const item = this.queue.shift()!;
      const r = item.reply;
      if (!('text' in item)) { this.finish(r, false); continue; }
      if (r.cut) continue;
      const how = r.delivery?.text ?? FALLBACK_DELIVERY;
      const input = engineText(item.text, how, this.style);
      if (!input) continue;
      const piece: Piece = { text: item.text, kind: item.kind, frames: [], spoken: false };
      r.pieces.push(piece);
      const ac = new AbortController();
      // a cut wakes the worker at once, whether or not the engine has answered its abort yet
      const woken = new Promise<void>((wake) => { this.current = { ac, reply: r, wake }; });
      const speaking = this.engine.speak(this.request(input, how), (pcm, rate) => { if (!r.cut && !ac.signal.aborted && !this.closed) this.send(r, piece, pcm, rate); }, ac.signal);
      try {
        const result = (await Promise.race([speaking, woken])) as { skipped?: string | null; spelled?: string[] } | undefined;
        if (result?.spelled?.length && !ac.signal.aborted && !r.cut) this.out.spelled?.(result.spelled, item.text);
        // the misfire guard gave the piece up (it misfired on the retry too): a piece the voice could not say, reported
        // and counted exactly as an engine error is (speech/guard.ts resolves with `skipped` rather than throwing)
        if (result?.skipped) throw new Error(result.skipped);
      } catch (e) {
        if (!ac.signal.aborted && !r.cut) {
          const text = message(e);
          r.errors.push(text);
          this.out.error(`The voice could not say "${item.text.slice(0, 60)}": ${text}`);
        }
      }
      speaking.catch(() => undefined);
      this.current = null;
      this.oddByte = null;
    }
    this.running = false;
    this.notify();
  }

  /** Hands one chunk out as frames of at most TALK_MAX_FRAME_SAMPLES samples, numbered, with the estimate moved on. */
  private send(r: ReplyState, piece: Piece, chunk: Buffer, rate: number) {
    let pcm = chunk;
    if (this.oddByte && this.oddByte.piece === piece) { pcm = Buffer.concat([Buffer.from([this.oddByte.byte]), chunk]); }
    this.oddByte = null;
    if (pcm.length % 2) { this.oddByte = { piece, byte: pcm[pcm.length - 1]! }; pcm = pcm.subarray(0, pcm.length - 1); }
    for (let o = 0; o < pcm.length; o += TALK_MAX_FRAME_SAMPLES * 2) {
      const part = pcm.subarray(o, Math.min(pcm.length, o + TALK_MAX_FRAME_SAMPLES * 2));
      const ms = (part.length / 2 / rate) * 1000, startAt = Math.max(this.playEnd, this.now());
      const f: Frame = { seq: this.seq++, ms, startAt, endAt: startAt + ms, played: false };
      this.playEnd = f.endAt;
      piece.frames.push(f);
      piece.spoken = true;
      r.lastSeq = f.seq;
      this.unplayed.push(f);
      this.out.audio(part, rate, f.seq);
    }
    this.notify();
  }

  /** A reply is finished for the session: handed out (or cut). It stays cuttable while its audio may still be playing. */
  private finish(r: ReplyState, cut: boolean) {
    if (r.handedOut) return;
    r.handedOut = true;
    r.cut = r.cut || cut;
    r.resolve({ replyId: r.id, text: r.shown, delivery: r.delivery, cut: r.cut, errors: r.errors });
    // played only once the page says its last frame was: a cut reply, or one that gave no audio, never was
    if (r.cut || r.lastSeq < 0) r.settlePlayed(false);
    else if (r.lastSeq <= this.lastPlayed) r.settlePlayed(true);
    else this.awaitingPlay.push(r);
  }

  /** Forgets replies that are handed out and whose audio is estimated to have played, and frames estimated played. */
  private prune() {
    const now = this.now();
    this.live = this.live.filter((r) => !r.handedOut || r.pieces.some((p) => p.frames.some((f) => !f.played && f.endAt > now)));
    while (this.unplayed[0] && this.unplayed[0].endAt <= now) this.unplayed.shift();
  }

  private notify() {
    if (this.closed) return;
    const speaking = this.speaking;
    if (speaking !== this.speakingSent) { this.speakingSent = speaking; this.out.speaking?.(speaking); }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const wait = this.playEnd + PLAYBACK_TAIL_MS - this.now();
    if (!this.running && !this.queue.length && wait > 0) {
      this.timer = setTimeout(() => { this.timer = null; this.prune(); this.notify(); }, wait + 5);
      this.timer.unref?.();
    }
    this.checkHeld();
  }

  /**
   * Longer pieces: lets go of sentences held for a longer piece when the voice would otherwise run dry, that is once
   * nothing is being made or queued and the page's playback is estimated to end within HOLD_LEAD_MS (at once when nothing
   * plays). Until then it waits, and looks again when that time comes. A no-op without longer pieces.
   */
  private checkHeld() {
    if (!this.group) return;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    if (this.closed || this.running || this.queue.length) return;
    // whole thoughts: a piece under the minimum is never let go only because the voice would run dry (it waits for more,
    // the reply's end or a tool call); with nothing playing yet that is what keeps a short opening from going alone
    const held = this.live.filter((r) => !r.cut && !r.ended && r.splitter.held && !r.splitter.short);
    if (!held.length) return;
    const wait = this.playEnd - HOLD_LEAD_MS - this.now();
    if (wait <= 0) { for (const r of held) r.splitter.release(); return; }
    this.holdTimer = setTimeout(() => { this.holdTimer = null; this.checkHeld(); }, wait + 1);
    this.holdTimer.unref?.();
  }
}
