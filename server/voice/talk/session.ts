import { coded } from '../../lib/http.js';
import type { OwnedProcessIdentity } from '../../../shared/unified.js';
import type { TalkSpeechSettings, VoiceCloseReason, VoiceTalkSettings, VoiceTranscriptLine } from '../../../shared/voice.js';
import { TALK_PROTOCOL, decodeTalkFrame, encodeTalkFrame, talkClientMessageSchema, type TalkCutReason, type TalkErrorCode, type TalkServerMessage, type TalkState } from '../../../shared/voice-talk.js';
import { talkReplyLineId, type CallOutput, type VoiceCall } from '../call.js';
import type { ModulesOn } from '../actions.js';
import { BrainPlanner } from './brain-planner.js';
import { brains } from './brain/registry.js';
import { createEars, EARS_RATE, type Ears, type EarsOptions, type HeardSpeech } from './ears.js';
import { Mouth, type MouthCut, type MouthReply } from './mouth.js';
import type { TalkProcessLedger } from './processes.js';
import { createSpeechEngine, type SpeechAt } from './speech/factory.js';
import type { AudioCppHost } from './speech/audiocpp-host.js';
import type { SpeechServerHost, SpeechLease } from './speech/host.js';
import { speechCppRequestVoice } from './speech/speechcpp.js';
import type { BrainContext, SpeechEngine, VoiceBrain } from './types.js';
import type { LocalEndpointConfig } from '../../local/endpoints.js';

/**
 * One voice talk call's session (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package G2): it owns and wires the call's
 * parts. The ears (ears.ts) hear the owner's microphone; the brain (a VoiceBrain from brain/registry.ts, behind
 * BrainPlanner, with the model and effort Settings name) answers; the speech engine (speech/factory.ts, on a lease from
 * the speech server host when the app runs speech.cpp) gives it a voice; the mouth (mouth.ts) turns the reply into speech
 * in order; and the call (call.ts) keeps what was said and asked and runs every tool call through its own checks. The
 * session is the call's CallOutput.
 *
 * The flow: an audio frame from the page goes to the ears. When the owner starts speaking while the voice speaks, the
 * voice is cut at once (barge-in), and the brain's turn that was writing what it said is stopped (FIX2), so his next
 * request does not wait for it; the cut reply is shown as what he heard of it. A finished stretch of speech is heard by
 * the call (`hear('you')`) and handed to it as a request (`request()`): the call asks the brain, whose reply streams back here through stream() and tool(), is shown
 * as it grows and spoken by the mouth; finished() ends it. The app's own lines (results, confirmations' questions, the turn
 * watcher's "finished", errors) arrive through say() and are spoken and shown the same way. Nothing here decides or
 * confirms anything: that is the call's.
 *
 * Secrets: the call scrubs each streamed delta, but a secret split across two deltas would pass that. So the reply is
 * released to the mouth and the page only up to a point no secret can straddle (a space, or a plain word's punctuation;
 * an open quote after a name and colon, or an unfinished private-key block, holds back from its start), redacted again
 * as a whole each time, and each piece is redacted once more after the mouth splits it (MouthOptions.scrub).
 *
 * Confirmations (FIX1): the app's own question is said through question(), whose promise resolves only when the page's
 * `played` messages cover its last frame (never the estimate); the call counts a spoken yes only after that. A finished
 * stretch of speech that is mostly what the voice is saying or just said is dropped as echo (isEcho, the ECHO_* constants)
 * before it is heard or handled; speech-start still cuts the voice. Real echo on speakers still needs the owner's live test.
 *
 * The transport (package H binds a WebSocket to it; this file builds no socket): connect() a TalkTransport, then feed it
 * acceptFrame() for each binary frame and acceptText() for each text frame. The session answers with TalkServerMessages
 * and speech frames through the transport. One transport at a time.
 *
 * Ending (stop()): the mouth is closed (nothing is handed out after it), the ears' thread and the brain's process are
 * stopped, the speech lease is released (the host keeps its server warm), and the brain's entry in
 * data/voice/processes.json is removed once its process is seen gone. A part that stops by itself during the call is
 * reported through `failed`, and the service ends the call with that reason.
 */

/** What the session sends to the page: JSON messages and binary speech frames. Package H's socket implements it. */
export interface TalkTransport {
  /** One text frame: a TalkServerMessage, to be JSON-encoded. */
  send(message: TalkServerMessage): void;
  /** One binary frame: a speech frame as encodeTalkFrame made it. */
  frame(bytes: Uint8Array): void;
  /** The call has ended and everything of it has stopped (after the last `state`, which a page that never said hello does not get): the socket closes. */
  end?(): void;
}

/** The parts a session is made of; the service's defaults are the real ones, tests pass stand-ins. */
export interface TalkParts {
  ears(o: EarsOptions): Ears;
  /** A new, unstarted brain of this runtime for one call (`c`: its settings and the Local models list, for the local brain). */
  brain(runtime: string, c?: BrainContext): VoiceBrain;
  /** The speech engine for these settings (their speech.cpp address is the lease's when the host runs the server; audio.cpp's
   * server is always the app's, at the lease's address, `at.url`). */
  engine(speech: TalkSpeechSettings, at?: SpeechAt): SpeechEngine;
}

export const defaultTalkParts: TalkParts = {
  ears: (o) => createEars(o),
  brain: (runtime, c) => brains.create(runtime, c),
  engine: (speech, at) => createSpeechEngine(speech, at ? { at } : {}),
};

export type TalkPart = 'ears' | 'brain' | 'speech';

/** A part could not start, or stopped during the call: which one, in plain words. */
export class TalkPartError extends Error {
  readonly code: string;
  constructor(readonly part: TalkPart, message: string, code = 'UNAVAILABLE') { super(message); this.code = code; }
}

export interface TalkSessionOptions {
  settings: VoiceTalkSettings;
  parts: TalkParts;
  /** The speech server host, for the speech.cpp engine: leased for the call, released when it ends. */
  host?: Pick<SpeechServerHost, 'acquire'>;
  /** The audio.cpp server host (2026-11-23), for the audio.cpp engine: leased for the call, released when it ends. */
  audioHost?: Pick<AudioCppHost, 'acquire'>;
  /** Where the brain's process identity is kept for recovery (data/voice/processes.json). */
  ledger?: Pick<TalkProcessLedger, 'record' | 'release'>;
  scrub(text: string): string;
  /** Why new work is held now (Pause everything), or undefined. */
  paused?(): string | undefined;
  /** A part stopped by itself during the call: the service ends the call. Not called once the session is stopping. */
  failed(part: TalkPart, message: string): void;
  /** Milliseconds since the epoch (the call's clock); Date.now when left out. */
  now?: () => number;
  /** Which modules are on (G1): the brain is offered no action of a module that is off. */
  offered?: ModulesOn;
  /** The app's Local models list now (2026-11-23): the local brain talks only to a server it holds. */
  localEndpoints?: () => readonly LocalEndpointConfig[];
}

/** How the app's own lines are said. */
export const APP_DELIVERY = 'Calm and clear, at an even pace.';
/** Consecutive pieces the voice could not say before the speech engine counts as stopped. */
export const SPEECH_FAILURES = 3;
const MAX_LINE = 8000;
const MAX_ERROR = 500;
/** Finished replies kept while their audio may still be playing (a cut then says what of them was heard). */
const KEPT_REPLIES = 8;
/** How often a starting brain is looked at for its process identity, so it is recorded before its start finishes. */
const IDENTITY_POLL_MS = 100;

/**
 * The echo filter (FIX1, 2026-11-17): the voice's own words coming back through the owner's microphone must never count
 * as the owner. A finished stretch of speech is dropped as echo when it is mostly what the voice is saying, or said within
 * the last ECHO_WINDOW_MS: more than ECHO_PAIR_SHARE of its word pairs are pairs the voice said, or (at ECHO_BAG_MIN_WORDS
 * words or more) at least ECHO_WORD_SHARE of its words are words the voice said. A single word is never judged echo (the
 * owner's bare "yes"); that it came after the question finished playing is the call's check. Words are compared
 * lower-cased, without punctuation. Barge-in is untouched: talking over the voice still cuts it at once.
 */
export const ECHO_WINDOW_MS = 4000;
export const ECHO_PAIR_SHARE = 0.5;
export const ECHO_WORD_SHARE = 0.8;
export const ECHO_BAG_MIN_WORDS = 4;

/**
 * Joining halves (2026-11-18, the owner: "build the joining two halves"): the owner pauses mid-sentence long enough for the
 * ears to take it as the end, the first half goes to the brain, and he carries on. When he starts speaking again within
 * JOIN_RESUME_MS of the first half being heard, while its turn is still open and has done nothing the owner could notice
 * (no reply text or sound, no acknowledgement clip, no tool call, nothing prepared: VoiceCall.withdraw()) and the voice is
 * not playing, that turn is stopped and its words kept; when he next finishes, both halves go as one request, the brain
 * told it replaces the one it was given (CONTINUES in brain/system.ts). Up to JOIN_MAX_PARTS halves join. Should he not
 * finish with words (a cough, too short, the voice's echo, mute), the kept words go on their own as before.
 */
export const JOIN_RESUME_MS = 4000;
export const JOIN_MAX_PARTS = 3;

/** Words with no capital mid-sentence that may open the second half: lower-cased when joined ("… the team. About it"). */
const JOIN_LOWER = new Set(['and', 'but', 'or', 'so', 'about', 'to', 'for', 'with', 'because', 'then', 'that', 'which', 'who', 'the', 'a', 'an', 'of', 'in', 'on', 'at', 'if', 'when', 'from', 'into', 'than', 'as', 'by', 'after', 'before', 'until', 'while', 'like', 'also', 'too', 'just', 'please', 'maybe', 'is', 'are', 'was', 'were', 'it', 'this', 'these', 'those', 'there', 'um', 'uh']);

/** Two halves of one sentence as one: the first's closing full stop dropped, the second's opening word lower-cased when it
 * is one that has no capital mid-sentence. A question mark or other ending is kept. */
export function joinHalves(first: string, second: string): string {
  const a = first.trim().replace(/[.…]+$/u, ''), b = second.trim();
  if (!a) return b;
  if (!b) return first.trim();
  const word = (b.match(/^[\p{L}']+/u)?.[0] ?? '').toLowerCase();
  const rest = JOIN_LOWER.has(word) && !/[?!]$/.test(a) ? b.charAt(0).toLowerCase() + b.slice(1) : b;
  return `${a} ${rest}`;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/** The words of a line, lower-cased, without punctuation or cue brackets' marks. */
export function echoWords(text: string): string[] {
  return text.toLowerCase().replace(/[’‘]/g, '\'').replace(/[^\p{L}\p{N}'\s]+/gu, ' ').split(/\s+/).map((w) => w.replace(/^'+|'+$/g, '')).filter(Boolean);
}

/** Whether a heard line is mostly what the voice said (each entry of `spoken` one line or reply the voice said). */
export function isEcho(heard: string, spoken: readonly string[]): boolean {
  const words = echoWords(heard);
  if (words.length < 2) return false;
  const pairs = new Set<string>(), bag = new Set<string>();
  for (const line of spoken) {
    const w = echoWords(line);
    for (let i = 0; i < w.length; i++) { bag.add(w[i]!); if (i) pairs.add(`${w[i - 1]} ${w[i]}`); }
  }
  let hit = 0;
  for (let i = 1; i < words.length; i++) if (pairs.has(`${words[i - 1]} ${words[i]}`)) hit++;
  if (hit / (words.length - 1) > ECHO_PAIR_SHARE) return true;
  return words.length >= ECHO_BAG_MIN_WORDS && words.filter((w) => bag.has(w)).length / words.length >= ECHO_WORD_SHARE;
}
const sameId = (a?: OwnedProcessIdentity, b?: OwnedProcessIdentity) => !!a && !!b && a.pid === b.pid && a.createdAt === b.createdAt && a.executable === b.executable;

// ---------------------------------------------------------------- redacting a stream

/** A private-key marker that may still be arriving at the end of the text. */
const KEY_TAIL = /-----(?:BEGIN|END)?[A-Z0-9 ]{0,90}-{0,4}$/;
const KEY_MARKER = /-----((?:BEGIN|END)) [A-Z0-9 ]{0,80}PRIVATE KEY-----/g;
/** A quoted value after a name and a colon or equals sign, still open: it may hold spaces, so it is held whole. */
const OPEN_QUOTE = /\b[A-Za-z_][A-Za-z0-9_-]*["']?\s*[:=](?!=)\s*(["'])[^"'\r\n]*$/;
/** A plain word ending in punctuation at the very end: safe to release at once (the splitter's early cut needs it). */
const PLAIN_END = /(?:^|\s)[\p{L}'’"”)]{1,24}[.?!,;:]["'’”)]?$/u;

/**
 * Releases a streamed text only up to where no secret can straddle the cut, redacted again as a whole each time, so a
 * secret split across deltas is never released in part. flush() releases the rest, redacted.
 */
export class StreamScrub {
  private raw = '';
  private out = '';
  constructor(private readonly scrub: (text: string) => string) {}

  push(delta: string): string {
    this.raw += delta;
    return this.release(this.safeEnd());
  }

  flush(): string { return this.release(this.raw.length); }

  private safeEnd(): number {
    const raw = this.raw;
    let end = /\s$/.test(raw) || PLAIN_END.test(raw) ? raw.length : raw.search(/\S*$/);
    let open = -1;
    for (const m of raw.slice(0, end).matchAll(KEY_MARKER)) {
      if (m[1] === 'BEGIN' && open < 0) open = m.index!;
      if (m[1] === 'END' && open >= 0) open = -1;
    }
    if (open >= 0) end = Math.min(end, open);
    const key = KEY_TAIL.exec(raw.slice(0, end).replace(/\s+$/, ''));
    if (key) end = Math.min(end, key.index);
    const quote = OPEN_QUOTE.exec(raw.slice(0, end));
    if (quote) end = Math.min(end, quote.index);
    return Math.max(0, end);
  }

  private release(end: number): string {
    const text = this.scrub(this.raw.slice(0, end));
    let add: string;
    if (text.startsWith(this.out)) add = text.slice(this.out.length);
    else {
      // the redaction reached back into text already released: release only what lies beyond it
      let i = 0;
      while (i < text.length && i < this.out.length && text[i] === this.out[i]) i++;
      add = text.slice(Math.max(i, this.out.length));
    }
    if (text.length >= this.out.length) this.out = text;
    return add;
  }
}

// ---------------------------------------------------------------- the session

interface ReplyLine {
  line: VoiceTranscriptLine;
  reply: MouthReply;
  scrub: StreamScrub;
  ended: boolean;
  cut: boolean;
  sent: boolean;
  /** What of it went to the voice, for the echo filter. */
  echo: SpokenText;
}

/** Text the voice was given, and until when its echo may come back (Infinity while it may still be playing). */
interface SpokenText { text: string; until: number }

export class TalkSession implements CallOutput {
  readonly planner: BrainPlanner;
  private readonly brain: VoiceBrain;
  private readonly now: () => number;
  private call?: VoiceCall;
  private transport?: TalkTransport;
  private hello = false;
  private ears?: Ears;
  private engine?: SpeechEngine;
  private mouth?: Mouth;
  private lease?: SpeechLease;
  private ready = false;
  private closed = false;
  private closeReason?: VoiceCloseReason;
  private stopping?: Promise<void>;
  private readonly startAbort = new AbortController();
  private muted = false;
  private sentState?: TalkState;
  private sentMuted?: boolean;
  /** Requests handed to the call and not finished yet. */
  private readonly open = new Set<string>();
  private readonly replies = new Map<string, ReplyLine>();
  private readonly appLines = new Set<string>();
  /** In-memory spelled fallback words accumulated into one updating call activity line (never written to disk, cleared on stop). */
  private readonly spelledWords = new Set<string>();
  private lineSeq = 0;
  private speechErrors = 0;
  private badFrames = 0;
  /** What the voice was given lately, for the echo filter. */
  private spoken: SpokenText[] = [];
  /** Heard lines dropped as the voice's own echo (for the call's record and tests). */
  echoes = 0;
  /** The last request made from the owner's words: what joining halves may stop and carry on. */
  private lastHeard?: { request: string; at: number; lineId: string; startMs: number; parts: number };
  /** Words of a withdrawn request, waiting for the rest of the sentence. */
  private joining?: { text: string; request: string; lineId: string; startMs: number; parts: number };
  /** Requests made by joining halves (for the call's record and tests). */
  joins = 0;
  /** Every brain process identity recorded for this call (a relaunch during start gives a second one). */
  private readonly brainIds: OwnedProcessIdentity[] = [];

  constructor(private readonly o: TalkSessionOptions) {
    this.now = o.now ?? Date.now;
    // the local brain (2026-11-23) reads its server from the settings and the Local models list; the CLI brains read neither
    this.brain = o.parts.brain(o.settings.brain.runtime, { settings: o.settings.brain, ...(o.localEndpoints ? { localEndpoints: o.localEndpoints } : {}) });
    this.brain.onExit = (reason) => this.partFailed('brain', reason);
    // acting cues off (speech.cpp's delivery setting, read at the call's start): the brain is not asked for a delivery line
    const plain = o.settings.speech.engine === 'speechcpp' && o.settings.speech.speechcpp.cues === false;
    // a local server takes no effort word from the app, so none is said to the brain as set
    const effort = o.settings.brain.runtime !== 'local' ? o.settings.brain.effort : '';
    this.planner = new BrainPlanner({ brain: this.brain, runtime: o.settings.brain.runtime, ...(o.settings.brain.model ? { model: o.settings.brain.model } : {}), ...(effort ? { effort } : {}), ...(plain ? { delivery: false } : {}), ...(o.offered ? { offered: o.offered } : {}) });
  }

  /** The call this session is the voice of (made with this session as its output). */
  attach(call: VoiceCall): void {
    if (this.call) throw new Error('This talk session already has its call.');
    this.call = call;
  }

  get callId(): string | undefined { return this.call?.id; }
  get isClosed(): boolean { return this.closed; }
  get state(): TalkState { return this.stateNow(); }
  /** The speech lease's server, when the app runs it (for the call's status). */
  get speechOwned(): boolean { return !!this.lease?.owned; }

  // ---------------------------------------------------------------- start

  /**
   * Makes every part ready, at once and side by side: the speech lease and the engine's health, the ears' models, the
   * brain's process. Resolves once all are ready (the call is then connected); rejects with the first part that failed,
   * in plain words, after the others were told to stop (stop() cleans up what did start).
   */
  async start(): Promise<void> {
    const call = this.need();
    const signal = this.startAbort.signal;
    let first: TalkPartError | undefined;
    const step = async (part: TalkPart, run: () => Promise<void>) => {
      try { await run(); } catch (error) {
        const e = error instanceof TalkPartError ? error : new TalkPartError(part, this.plain(error));
        first ??= e;
        this.startAbort.abort();
        throw e;
      }
    };
    await Promise.allSettled([step('speech', () => this.startSpeech(signal)), step('ears', () => this.startEars()), step('brain', () => this.startBrain())]);
    if (this.closed) throw coded('The call ended before the voice was ready.', 'CANCELLED');
    if (first) throw first;
    this.ready = true;
    // the acknowledgement clips are made in the call's voice now; replies wait for them
    void this.mouth!.prepare().catch(() => undefined);
    call.connected();
    // what the brain started with that the owner should know (Codex: the global instructions file riding along)
    for (const notice of this.brain.notices ?? []) call.note('status', 'done', notice);
    this.updateState();
  }

  private async startSpeech(signal: AbortSignal): Promise<void> {
    const s = this.o.settings, speech = s.speech;
    let forEngine = speech;
    // speech.cpp: the voice file's name, else the built-in speaker Settings name (2026-11-18), else `none`
    // kokoro: the chosen speaker id (default af_heart), used for every sentence of the call
    let voice = speech.engine === 'openai-compatible'
      ? speech.openaiCompatible.voice
      : speech.engine === 'kokoro'
        ? (speech.kokoro.speaker.trim() || 'af_heart')
        : speechCppRequestVoice(speech.speechcpp);
    if (speech.engine === 'speechcpp' && this.o.host) {
      let lease: SpeechLease;
      try { lease = await this.o.host.acquire({ speechcpp: speech.speechcpp, keepWarmMinutes: s.keepWarmMinutes }, signal); } catch (error) { throw new TalkPartError('speech', this.plain(error)); }
      if (this.closed) { lease.release(); throw new TalkPartError('speech', 'The call ended before the voice was ready.', 'CANCELLED'); }
      this.lease = lease;
      forEngine = { ...speech, speechcpp: { ...speech.speechcpp, url: lease.url } };
      // the lease names the voice file's voice; with no voice file the speaker (a request option) is kept
      if (speech.speechcpp.voiceFile.trim()) voice = lease.voice;
    }
    // audio.cpp (2026-11-23): its server is always the app's; the voice reference is the engine's own, sent with each piece
    let at: SpeechAt | undefined;
    if (speech.engine === 'audiocpp') {
      if (!this.o.audioHost) throw new TalkPartError('speech', 'The audio.cpp server is started by Lattice Aspect, and this service has no host for it.');
      let lease: SpeechLease;
      try { lease = await this.o.audioHost.acquire({ audiocpp: speech.audiocpp, keepWarmMinutes: s.keepWarmMinutes }, signal); } catch (error) { throw new TalkPartError('speech', this.plain(error)); }
      if (this.closed) { lease.release(); throw new TalkPartError('speech', 'The call ended before the voice was ready.', 'CANCELLED'); }
      this.lease = lease;
      at = { url: lease.url };
      voice = '';
    }
    let engine: SpeechEngine;
    try { engine = at ? this.o.parts.engine(forEngine, at) : this.o.parts.engine(forEngine); } catch (error) { throw new TalkPartError('speech', this.plain(error)); }
    const problem = await engine.health().catch((error: unknown) => this.plain(error));
    if (problem) { engine.close?.(0); throw new TalkPartError('speech', problem); }
    if (this.closed) { engine.close?.(0); throw new TalkPartError('speech', 'The call ended before the voice was ready.', 'CANCELLED'); }
    this.engine = engine;
    for (const notice of engine.notices ?? []) this.call?.note('status', 'done', notice);
    // speech.cpp's delivery settings, as they were when the call started (the variation is the engine's, factory.ts)
    const cpp = speech.engine === 'speechcpp' ? speech.speechcpp : undefined;
    this.mouth = new Mouth({
      engine, voice, scrub: (t) => this.o.scrub(t), cues: cpp?.cues !== false, pieces: cpp?.pieces ?? 'sentences',
      out: {
        audio: (pcm, rate, seq) => { this.speechErrors = 0; this.transport?.frame(encodeTalkFrame({ kind: 'speech', rate, seq, pcm })); },
        delivery: (id, d, applied) => { if (!this.appLines.has(id)) this.send({ type: 'delivery', lineId: id, text: clip(this.o.scrub(d.text), 200), applied }); },
        error: (message) => {
          this.error('speech', message, false);
          if ((this.speechErrors += 1) >= SPEECH_FAILURES) this.partFailed('speech', `The voice could not say ${SPEECH_FAILURES} pieces in a row, so the call was ended. The last: ${message}`);
        },
        speaking: (on) => { if (!on) this.voiceQuiet(); this.updateState(); },
        spelled: (words) => {
          let added = false;
          for (const raw of words) {
            const w = raw.trim();
            if (w && !this.spelledWords.has(w)) {
              if (this.spelledWords.size < 60) { this.spelledWords.add(w); added = true; }
            }
          }
          if (added) this.call?.upsertNote('a-spelled', 'status', 'done', `spelled: ${[...this.spelledWords].join(', ')}`);
        },
      },
    });
  }

  private async startEars(): Promise<void> {
    const ears = this.o.parts.ears({
      folders: this.o.settings.ears,
      confirmationWaiting: () => this.confirmationWaiting(),
      events: {
        speechStart: () => this.onSpeechStart(),
        speechEnd: (heard) => this.onSpeechEnd(heard),
        ignored: () => { this.flushJoin(); this.updateState(); },
        quiet: () => this.flushJoin(),
        error: (message, fatal) => { if (fatal) this.partFailed('ears', message); else this.error('ears', message, false); },
      },
    });
    this.ears = ears;
    if (this.closed) return;
    await ears.start();
  }

  private async startBrain(): Promise<void> {
    // the identity is recorded the moment the brain has one, before its start has finished
    const poll = setInterval(() => this.noteBrainIdentity(), IDENTITY_POLL_MS);
    poll.unref?.();
    try { await this.planner.ready(); } finally { clearInterval(poll); this.noteBrainIdentity(); }
  }

  private noteBrainIdentity(): void {
    const id = this.brain.identity;
    if (!id || this.brainIds.some((x) => sameId(x, id))) return;
    this.brainIds.push({ pid: id.pid, createdAt: id.createdAt, executable: id.executable });
    try { this.o.ledger?.record(id, { runtime: this.o.settings.brain.runtime, callId: this.call?.id ?? '' }); } catch { /* recovery then has less to go on */ }
  }

  // ---------------------------------------------------------------- the transport (package H)

  /**
   * Binds the page's socket. Refused with CONFLICT while another is bound (the socket's `busy`). Returns the function
   * that unbinds it (the socket closed); the call goes on until it is ended.
   */
  connect(transport: TalkTransport): () => void {
    if (this.transport) throw coded('Another connection is already carrying this call.', 'CONFLICT');
    this.transport = transport;
    this.hello = false;
    this.sentState = undefined;
    return () => { if (this.transport === transport) { this.transport = undefined; this.hello = false; } };
  }

  /** One binary frame from the page: microphone audio (ignored before hello, while muted and once closed). */
  acceptFrame(bytes: Uint8Array): void {
    if (!this.hello || this.closed || this.muted || !this.ears) return;
    const f = decodeTalkFrame(bytes);
    if (!f || f.kind !== 'mic') {
      if ((this.badFrames += 1) === 1) this.error('bad_message', 'The page sent an audio frame the service cannot read; such frames are dropped.', false);
      return;
    }
    this.ears.accept(f.pcm, f.rate);
  }

  /** One text frame from the page: a TalkClientMessage as JSON. */
  acceptText(text: string): void {
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { this.error('bad_message', 'The page sent a message that is not JSON.', false); return; }
    const parsed = talkClientMessageSchema.safeParse(raw);
    if (!parsed.success) { this.error('bad_message', 'The page sent a message the service does not know.', false); return; }
    const m = parsed.data;
    if (m.type === 'played') { this.mouth?.played({ seq: m.seq, drained: m.drained }); return; }
    const call = this.call;
    if (!call || m.callId !== call.id) { this.error('bad_message', 'That hello names another call.', false); return; }
    if (m.protocol !== TALK_PROTOCOL) { this.error('bad_message', `The page speaks talk protocol ${m.protocol}; this service speaks ${TALK_PROTOCOL}. Reload the page.`, false); return; }
    if (m.mic.rate !== EARS_RATE) { this.error('bad_message', `The microphone must send ${EARS_RATE} Hz mono audio; the page offered ${m.mic.rate} Hz.`, false); return; }
    this.hello = true;
    this.send({ type: 'ready', protocol: TALK_PROTOCOL, callId: call.id, mic: { rate: m.mic.rate, frameSamples: m.mic.frameSamples } });
    this.updateState(true);
  }

  // ---------------------------------------------------------------- the ears

  private onSpeechStart(): void {
    if (this.closed) return;
    // barge-in: the owner speaks over the voice, which stops at once, and so does the turn writing what it said (FIX2):
    // a tool call already in the app's hands finishes, and what he says now is the next request, started as soon as heard
    if (this.mouth?.speaking) this.cutVoice('barge-in');
    else this.tryJoin();
    this.updateState();
  }

  /**
   * Joining halves: stops the request just heard when he carries on before anything of it was said or done. Text the
   * brain wrote that is still held back (the scrubber's last word, an open delivery bracket) does not refuse the join:
   * nothing of it reached him, and the stopped turn's reply is cut when it unwinds (finished(…, stopped), endReply), so
   * none of it is spoken over him or shown (2026-11-20).
   */
  private tryJoin(): void {
    const last = this.lastHeard, call = this.call;
    if (!last || !call || this.joining || this.closed || this.muted) return;
    if (this.now() - last.at > JOIN_RESUME_MS || last.parts >= JOIN_MAX_PARTS || !this.open.has(last.request)) return;
    const r = this.replies.get(last.request);
    if (r && (r.line.text || r.sent || r.cut || r.reply.ack !== null)) return;
    const kept = call.withdraw(last.request);
    if (!kept) return;
    this.lastHeard = undefined;
    this.joining = { text: kept.text, request: last.request, lineId: last.lineId, startMs: last.startMs, parts: last.parts };
  }

  /** Joining halves: he did not finish with words after all; the kept words go on their own, as a new request. */
  private flushJoin(): void {
    const j = this.joining, call = this.call;
    if (!j) return;
    this.joining = undefined;
    if (this.closed || !call || !call.active || this.o.paused?.()) return;
    const id = call.request(j.text, j.request);
    if (!id) return;
    this.open.add(id);
    this.lastHeard = { request: id, at: this.now(), lineId: j.lineId, startMs: j.startMs, parts: j.parts };
    this.updateState();
  }

  private onSpeechEnd(heard: HeardSpeech): void {
    const call = this.call;
    // nothing is taken as a request until every part is ready: the reply would have no voice to go to
    if (this.closed || this.muted || !this.ready || !call || !call.active) return;
    const text = heard.text.trim();
    if (!text) { this.flushJoin(); return; }
    // the voice's own words coming back through the microphone: never a request, never a line the owner said
    if (isEcho(text, this.recentlySpoken())) { this.echoes += 1; this.flushJoin(); this.updateState(); return; }
    const endMs = Math.max(0, this.now() - call.startedAt);
    // joining halves: the kept words and these are one sentence, one line of his and one request
    const join = this.joining;
    this.joining = undefined;
    const words = join ? joinHalves(join.text, text) : text;
    const startMs = join?.startMs ?? Math.max(0, endMs - heard.speechMs);
    // only these words are a new fragment of his (what a spoken yes is checked against); the line shows the whole sentence.
    // The line is the call's own, under its id and with its text (2026-11-23: one line, not a socket copy beside it)
    const kept = call.hear('you', text, join ? words : undefined);
    const lineId = kept?.id ?? join?.lineId ?? `you-${(this.lineSeq += 1)}`;
    this.send({ type: 'transcript', line: { id: lineId, speaker: 'you', text: clip(this.o.scrub(kept?.text ?? words), MAX_LINE), startMs, endMs }, final: true });
    const held = this.o.paused?.();
    if (held) { this.say(held, null); this.updateState(); return; }
    const id = call.request(words, join?.request);
    if (id) {
      this.open.add(id);
      if (join) this.joins += 1;
      this.lastHeard = { request: id, at: this.now(), lineId, startMs, parts: (join?.parts ?? 0) + 1 };
    }
    this.updateState();
  }

  private confirmationWaiting(): boolean {
    const call = this.call;
    return !!call && call.view(call.owner).pending.some((p) => p.spokenAllowed);
  }

  // ---------------------------------------------------------------- CallOutput: the call's voice

  say(text: string, request: string | null, lineId?: string): boolean {
    return !!this.appLine(text, request, lineId);
  }

  /** A question in the app's own words, said and shown as say() does: resolves true once the page reports it all played. */
  question(text: string, request: string | null, lineId?: string): Promise<boolean> | null {
    return this.appLine(text, request, lineId)?.played ?? null;
  }

  private appLine(text: string, request: string | null, lineId?: string): MouthReply | null {
    const call = this.call;
    if (this.closed || !this.ready || !this.mouth || !call) return null;
    const words = this.o.scrub(text).trim();
    if (!words) return null;
    // what the brain already wrote for this request is spoken first
    if (request) this.endReply(request);
    // the call's id for the line when it keeps one; a line only said (not recorded) has the session's own
    const id = lineId ?? `app-${(this.lineSeq += 1)}`;
    this.appLines.add(id);
    const reply = this.mouth.reply(id);
    reply.text(`[delivery: ${APP_DELIVERY}]\n${words}`);
    reply.end();
    this.spoken.push({ text: words, until: Infinity });
    const at = Math.max(0, this.now() - call.startedAt);
    this.send({ type: 'transcript', line: { id, speaker: 'app', text: clip(words, MAX_LINE), startMs: at, endMs: at }, final: true });
    this.updateState();
    return reply;
  }

  /** What the voice is saying, or said within ECHO_WINDOW_MS; older entries are forgotten. */
  private recentlySpoken(): string[] {
    const since = this.now() - ECHO_WINDOW_MS;
    this.spoken = this.spoken.filter((s) => s.until >= since);
    return this.spoken.map((s) => s.text);
  }

  /** The voice went quiet (or was cut): what it was given can echo back for ECHO_WINDOW_MS more. */
  private voiceQuiet(): void {
    const now = this.now();
    for (const s of this.spoken) if (s.until === Infinity) s.until = now;
  }

  stream(delta: string, request: string): void {
    const r = this.replyFor(request);
    if (!r || r.ended) return;
    if (r.cut) return;
    this.show(r, r.reply.text(r.scrub.push(delta)));
  }

  tool(name: string, request: string): void {
    const r = this.replyFor(request);
    if (!r || r.ended || r.cut) return;
    r.reply.tool(name);
  }

  finished(request: string, stopped = false): void {
    this.open.delete(request);
    this.endReply(request, stopped);
    const r = this.replies.get(request);
    if (r) {
      if (r.sent || r.line.text) this.sendLine(r, true);
      // kept while its audio may still be playing, so a cut can still say what of it was heard (FIX2); at most a few
      if (r.cut) this.replies.delete(request);
      else {
        void r.reply.played.then(() => { if (this.replies.get(request) === r) this.replies.delete(request); });
        const ended = [...this.replies].filter(([, x]) => x.ended);
        for (const [key] of ended.slice(0, Math.max(0, ended.length - KEPT_REPLIES))) this.replies.delete(key);
      }
    }
    this.updateState();
  }

  /** Quiet context: the brain is given the screen's focus with every request already (call.ts runDelegation). */
  context(_summary: string): void { /* nothing to send: no separate voice model to tell */ }

  mute(muted: boolean): boolean {
    if (this.closed) return false;
    this.muted = muted;
    if (muted) {
      this.ears?.reset();
      this.flushJoin();
      if (this.mouth?.speaking) this.cutVoice('muted');
    }
    this.updateState();
    return true;
  }

  async cut(): Promise<boolean> {
    if (this.closed || !this.mouth) return false;
    const was = this.mouth.speaking;
    const c = this.cutVoice('interrupted');
    return was || c.replies.length > 0;
  }

  // ---------------------------------------------------------------- replies

  private replyFor(request: string): ReplyLine | undefined {
    const call = this.call;
    if (this.closed || !this.mouth || !call) return undefined;
    let r = this.replies.get(request);
    if (!r) {
      const id = talkReplyLineId(request), at = Math.max(0, this.now() - call.startedAt);
      r = { line: { id, speaker: 'assistant', text: '', startMs: at, endMs: at }, reply: this.mouth.reply(id), scrub: new StreamScrub((t) => this.o.scrub(t)), ended: false, cut: false, sent: false, echo: { text: '', until: Infinity } };
      this.replies.set(request, r);
      this.spoken.push(r.echo);
    }
    return r;
  }

  /**
   * The brain's reply for a request is complete: what was held back is released, and the mouth told it ended. `stopped`:
   * its request was withdrawn (joining halves) or cancelled (2026-11-20), so the reply is cut instead: what the scrubber
   * still holds (a last word with no space after it yet) and what the mouth holds (an open delivery bracket, an unfinished
   * sentence) is never spoken or shown, and its line, when one was shown, ends marked cut. Before, both were released
   * here, so a withdrawn half's fragment was spoken while the owner said the rest, and Cancel finished the sentence aloud.
   */
  private endReply(request: string, stopped = false): void {
    const r = this.replies.get(request);
    if (!r || r.ended) return;
    if (stopped && !r.cut) {
      r.reply.drop();
      r.cut = true;
    } else if (!r.cut) {
      const rest = r.reply.text(r.scrub.flush());
      this.show(r, rest + r.reply.end());
    }
    r.ended = true;
    if (r.reply.cut) r.cut = true;
  }

  private show(r: ReplyLine, shown: string): void {
    if (r.reply.cut) { r.cut = true; return; }
    if (!shown) return;
    r.echo.text = clip(r.echo.text + shown, MAX_LINE);
    r.echo.until = Infinity;
    if (!this.spoken.includes(r.echo)) this.spoken.push(r.echo);
    r.line.text = clip(r.line.text + shown, MAX_LINE);
    this.sendLine(r, false);
  }

  private sendLine(r: ReplyLine, final: boolean): void {
    const call = this.call;
    if (call) r.line.endMs = Math.max(r.line.startMs, this.now() - call.startedAt);
    r.sent = true;
    this.send({ type: 'transcript', line: { ...r.line }, final, ...(r.cut ? { cut: true } : {}) });
  }

  /**
   * Stops the voice now: nothing more of what was being said is spoken, the page drops its queue, the replies are marked
   * cut and shown as what the owner actually heard of them. The call is told (replyCut): on a barge-in (the owner spoke
   * over the voice) a turn still writing a cut reply is stopped, so what he says next starts at once (FIX2); Stop talking
   * and mute only cut the voice.
   */
  private cutVoice(reason: TalkCutReason): MouthCut {
    const c = this.mouth!.cut(reason);
    this.voiceQuiet();
    this.send({ type: 'cut', fromSeq: c.fromSeq, reason });
    for (const cut of c.replies) {
      const found = [...this.replies].find(([, x]) => x.line.id === cut.replyId);
      if (!found) continue;
      const [request, r] = found;
      if (r.cut) continue;
      r.cut = true;
      r.line.text = clip(this.o.scrub(cut.heardText).trim(), MAX_LINE);
      if (r.sent || r.line.text) this.sendLine(r, r.ended);
      if (r.ended) this.replies.delete(request);
      this.call?.replyCut(request, cut.heardText, reason === 'barge-in');
    }
    this.updateState();
    return c;
  }

  // ---------------------------------------------------------------- state and messages

  private stateNow(): TalkState {
    if (this.closed) return 'closed';
    if (!this.ready) return 'connecting';
    if (this.mouth?.speaking) return 'speaking';
    if (this.ears?.speaking) return 'hearing';
    if (this.open.size) return 'thinking';
    return 'listening';
  }

  private updateState(force = false): void {
    const state = this.stateNow();
    if (!force && state === this.sentState && this.muted === this.sentMuted) return;
    if (!this.hello) return;
    this.sentState = state;
    this.sentMuted = this.muted;
    this.send({ type: 'state', state, muted: this.muted, ...(state === 'closed' && this.closeReason ? { reason: this.closeReason } : {}) });
  }

  private send(message: TalkServerMessage): void {
    const t = this.transport;
    if (!t || (!this.hello && message.type !== 'error' && message.type !== 'ready')) return;
    try { t.send(message); } catch { /* the socket's own; the call goes on */ }
  }

  private error(code: TalkErrorCode, message: string, fatal: boolean): void {
    this.send({ type: 'error', code, message: clip(this.o.scrub(message), MAX_ERROR), fatal });
  }

  private partFailed(part: TalkPart, message: string): void {
    if (this.closed) return;
    this.error(part, message, true);
    this.o.failed(part, message);
  }

  private plain(error: unknown): string {
    return clip(this.o.scrub(String((error as Error)?.message ?? error ?? 'error').replace(/\s+/g, ' ').trim()) || 'It failed without a reason.', MAX_ERROR);
  }

  private need(): VoiceCall {
    if (!this.call) throw new Error('The talk session has no call yet.');
    return this.call;
  }

  // ---------------------------------------------------------------- ending

  /**
   * Ends everything this session started: the mouth (nothing handed out after this), the ears' thread, the brain's
   * process, the speech lease (the host keeps its server warm), and the brain's record once it is gone. Safe to call
   * twice; resolves when all of it has stopped.
   */
  stop(reason: VoiceCloseReason): Promise<void> {
    if (this.stopping) return this.stopping;
    this.closed = true;
    this.closeReason = reason;
    this.startAbort.abort();
    this.stopping = (async () => {
      if (this.mouth) {
        const c = this.mouth.close('ended');
        if (c.replies.length) this.send({ type: 'cut', fromSeq: c.fromSeq, reason: 'ended' });
      }
      await Promise.allSettled([this.ears?.stop(), this.planner.stop()]);
      this.noteBrainIdentity();
      this.lease?.release();
      this.lease = undefined;
      this.engine?.close?.(this.o.settings.keepWarmMinutes);
      this.engine = undefined;
      this.spelledWords.clear();
      for (const id of this.brainIds) await this.o.ledger?.release(id).catch(() => false);
      this.updateState(true);
      try { this.transport?.end?.(); } catch { /* the socket's own */ }
    })();
    return this.stopping;
  }
}
