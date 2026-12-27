import type { SpeechChunk, SpeechEngine, SpeechRequest, SpeechResult, SpeechVoice } from '../types.js';

/**
 * The misfire guard (2026-11-17, package B1): wraps any speech engine and watches each piece as it streams. Drama 3
 * sometimes makes a piece of near-silence, or one that runs on (drama3\NOTES.md: two of 18 takes, 23 s and 11 s of
 * near-silence). Ported from the proof's synthOnce() and the talk server's retry (bench\talk\drama3.mjs, talk-server.mjs),
 * with the proof's thresholds:
 *
 * - The audio is looked at in GUARD_WINDOW_MS windows. A window whose RMS is under GUARD_SILENCE_RMS (about -45 dBFS) is
 *   near-silent. Near-silent windows are held back and passed on only when sound resumes, so an ordinary pause still
 *   plays and a misfire's silence never does.
 * - A misfire is more than GUARD_SILENCE_MS of near-silence in a row (or no sound in the first GUARD_SILENCE_MS), or more
 *   audio than GUARD_MS_PER_WORD per spoken word plus GUARD_EXTRA_MS.
 * - A misfire stops that request at once (the engine's signal), and the piece is made again once with the seed
 *   GUARD_RETRY_SEED_STEP higher. A second misfire skips the piece: its result says so (`skipped`, and each misfire in
 *   `misfires`). Audio passed on before a run-on was caught has already played, so a retry repeats those words, as in the
 *   proof. The mouth counts a skipped piece as one the voice could not say, as it does an engine error (2026-11-20), and
 *   the factory's guard logs each misfire (onMisfire, speech/factory.ts misfireLine).
 *
 * Laughs and sighs (decided here, deliberately): the proof measured an inline [laughs] adding 2.9 s of audio, little of it
 * above the near-silence level, so a quiet laugh could pass GUARD_SILENCE_MS and be cut, and the extra length counts
 * against the length limit too. Each quiet cue in a piece (an inline [laughs], (laugh), (chuckle), [sighs], (sigh) and
 * the like in the text, or a laugh, chuckle, giggle or sigh named in the delivery), up to GUARD_MAX_QUIET_CUES, gives
 * the piece GUARD_QUIET_CUE_MS more audio before the length limit and a budget of the same size of quiet: a run of
 * near-silence past GUARD_SILENCE_MS draws on that budget, and is a misfire only once the budget is spent. So a piece
 * with a laugh can hold one laugh's quiet stretch (up to 4.5 s in a row) and no more, while a piece without one is
 * watched exactly as the proof watched it; the misfires the proof saw (11 s and 23 s) are still caught.
 */

/** A window of audio the guard looks at. */
export const GUARD_WINDOW_MS = 20;
/** A window below this RMS (16-bit samples; about -45 dBFS) is near-silent. */
export const GUARD_SILENCE_RMS = 180;
/** More near-silence than this in a row inside a piece (or before its first sound) is a misfire. */
export const GUARD_SILENCE_MS = 1500;
/** Audio longer than words x GUARD_MS_PER_WORD + GUARD_EXTRA_MS is a misfire. */
export const GUARD_MS_PER_WORD = 600;
export const GUARD_EXTRA_MS = 2000;
/** The seed used when a request names none (the proof's), and the step to the retry's seed. */
export const GUARD_SEED = 42;
export const GUARD_RETRY_SEED_STEP = 1000;
/** Attempts per piece: the first and one retry. */
export const GUARD_ATTEMPTS = 2;
/** Per quiet cue (laugh, sigh): extra audio allowed, and extra near-silence allowed in all (the proof measured 2.9 s). */
export const GUARD_QUIET_CUE_MS = 3000;
export const GUARD_MAX_QUIET_CUES = 3;

export interface GuardMisfire {
  seed: number;
  /** In plain words: "near-silence over 1500 ms", "audio longer than ...". */
  reason: string;
  /** How far into the piece's audio it was caught. */
  atAudioMs: number;
  /** How much of that attempt had already been passed on (and played) when it was caught. */
  sentMs: number;
}

export interface GuardedResult extends SpeechResult {
  /** The seed of the attempt that was kept (or the last one tried). */
  seed: number;
  misfires: GuardMisfire[];
  /** Set when both attempts misfired and the piece was left out: why, in plain words. */
  skipped: string | null;
}

export interface SpeechGuardOptions {
  /** Told of each misfire as it is caught (for a log line); `retrying` is false when the piece is skipped. */
  onMisfire?(m: GuardMisfire & { text: string; retrying: boolean }): void;
}

/** Words that are spoken: the text without bracket cues, parenthesised laugh or sigh cues and speaker marks. */
export function spokenWords(text: string): number {
  return text.replace(/<\|[^|]*\|>/g, ' ').replace(/\[[^\]]*\]/g, ' ').replace(QUIET_PAREN, ' ').trim().split(/\s+/).filter(Boolean).length;
}

const QUIET_WORD = /\b(?:laugh(?:s|ing|ter)?|chuckl(?:e|es|ing)|giggl(?:e|es|ing)|sigh(?:s|ing)?)\b/i;
const QUIET_PAREN = /\(\s*(?:laugh|laughs|laughing|chuckle|chuckles|giggles?|sigh|sighs|sighing)\s*\)/gi;
const QUIET_BRACKET = /\[[^\]]*\b(?:laugh(?:s|ing|ter)?|chuckl(?:e|es|ing)|giggl(?:e|es|ing)|sigh(?:s|ing)?)\b[^\]]*\]/gi;

/** How many quiet cues (laughs, sighs) a piece carries, counted from its text and its delivery, at most GUARD_MAX_QUIET_CUES. */
export function quietCues(p: Pick<SpeechRequest, 'text' | 'delivery'>): number {
  const inText = (p.text.match(QUIET_BRACKET)?.length ?? 0) + (p.text.match(QUIET_PAREN)?.length ?? 0);
  const inDelivery = p.delivery && QUIET_WORD.test(p.delivery) ? 1 : 0;
  return Math.min(GUARD_MAX_QUIET_CUES, inText + inDelivery);
}

/** Watches one attempt's audio: holds near-silence, passes sound on, and says when it has misfired. */
class Watch {
  misfire: Omit<GuardMisfire, 'seed'> | null = null;
  sent = 0;
  private rate = 0;
  private win = 0;
  private pend: Buffer = Buffer.alloc(0);
  private held: Buffer[] = [];
  private heldSamples = 0;
  private heard = false;
  private quietBudget: number;
  private maxSamples = 0;

  constructor(private readonly words: number, private readonly cues: number, private readonly pass: SpeechChunk, private readonly speed = 1) {
    this.quietBudget = cues * GUARD_QUIET_CUE_MS;
  }

  private ms(samples: number) { return Math.round(samples / this.rate * 1000); }

  private release(buf: Buffer) {
    if (!buf.length) return;
    this.sent += buf.length / 2;
    this.pass(buf, this.rate);
  }

  private flushHeld() {
    for (const b of this.held) this.release(b);
    this.held = []; this.heldSamples = 0;
  }

  /** Takes a piece of audio; returns true once it has misfired (nothing more is passed on after that). */
  take(pcm: Buffer, rate: number): boolean {
    if (this.misfire) return true;
    if (rate !== this.rate) { // the first piece, or a server that changed its rate: start the windows again
      if (this.rate) { this.flushHeld(); this.release(this.pend.subarray(0, this.pend.length - (this.pend.length % 2))); this.pend = Buffer.alloc(0); }
      this.rate = rate;
      this.win = Math.max(1, Math.round(rate * GUARD_WINDOW_MS / 1000)) * 2;
      const slowFactor = this.speed > 0 && this.speed < 1 ? 1 / this.speed : 1;
      this.maxSamples = (this.words * GUARD_MS_PER_WORD * slowFactor + GUARD_EXTRA_MS + this.cues * GUARD_QUIET_CUE_MS) / 1000 * rate;
    }
    this.pend = this.pend.length ? Buffer.concat([this.pend, pcm]) : pcm;
    const whole = this.pend.length - (this.pend.length % this.win);
    const silenceLimit = GUARD_SILENCE_MS / 1000 * rate;
    for (let o = 0; o < whole; o += this.win) {
      const w = this.pend.subarray(o, o + this.win);
      let sum = 0;
      for (let i = 0; i < w.length; i += 2) { const s = w.readInt16LE(i); sum += s * s; }
      if (Math.sqrt(sum / (w.length / 2)) < GUARD_SILENCE_RMS) {
        this.held.push(Buffer.from(w)); this.heldSamples += w.length / 2;
        if (this.heldSamples > silenceLimit) {
          // a laugh's quiet stretch draws on the piece's budget, one window at a time
          const step = w.length / 2 / rate * 1000;
          if (this.quietBudget >= step) { this.quietBudget -= step; continue; }
          const what = this.heard ? `near-silence over ${GUARD_SILENCE_MS} ms` : `no sound in the first ${GUARD_SILENCE_MS} ms`;
          this.misfire = { reason: this.cues ? `${what} (beyond the allowance for ${this.cues === 1 ? 'a laugh or sigh' : `${this.cues} laughs or sighs`})` : what, atAudioMs: this.ms(this.sent + this.heldSamples), sentMs: this.ms(this.sent) };
          return true;
        }
        continue;
      }
      this.heard = true; this.flushHeld(); this.release(Buffer.from(w));
      if (this.sent > this.maxSamples) {
        this.misfire = { reason: `audio longer than ${GUARD_MS_PER_WORD} ms per word + ${GUARD_EXTRA_MS} ms${this.cues ? ` + ${this.cues * GUARD_QUIET_CUE_MS} ms for its laughs or sighs` : ''}`, atAudioMs: this.ms(this.sent), sentMs: this.ms(this.sent) };
        return true;
      }
    }
    this.pend = Buffer.from(this.pend.subarray(whole));
    return false;
  }

  /** The attempt ended without a misfire: the held pause and the part window left over are passed on. */
  end() {
    if (this.misfire) return;
    this.flushHeld();
    this.release(this.pend.subarray(0, this.pend.length - (this.pend.length % 2)));
    this.pend = Buffer.alloc(0);
  }
}

export class SpeechGuard implements SpeechEngine {
  readonly id: SpeechEngine['id'];
  readonly cues: SpeechEngine['cues'];

  constructor(readonly engine: SpeechEngine, private readonly o: SpeechGuardOptions = {}) {
    this.id = engine.id;
    this.cues = engine.cues;
    if (engine.addVoice) this.addVoice = (ref: string) => engine.addVoice!(ref);
    if (engine.spokenText) this.spokenText = (text: string) => engine.spokenText!(text);
    if (engine.speechSpeed !== undefined) this.speechSpeed = engine.speechSpeed;
    if (engine.deterministic !== undefined) this.deterministic = engine.deterministic;
    if (engine.close) this.close = (keepWarmMinutes?: number) => engine.close!(keepWarmMinutes);
  }

  addVoice?: (ref: string) => Promise<SpeechVoice>;
  spokenText?: (text: string) => string;
  speechSpeed?: number;
  deterministic?: boolean;
  get notices(): readonly string[] | undefined { return this.engine.notices; }
  close?: (keepWarmMinutes?: number) => void;

  health(): Promise<string | null> { return this.engine.health(); }

  voices(): Promise<SpeechVoice[]> { return this.engine.voices(); }

  async speak(p: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<GuardedResult> {
    // Size the audio duration limit from what the engine actually speaks (e.g. Kokoro expands paths, URLs and numbers)
    // and account for slower speechSpeed (e.g. 0.5x takes twice as long per word).
    const spoken = this.engine.spokenText ? this.engine.spokenText(p.text) : p.text;
    const words = Math.max(spokenWords(p.text), spokenWords(spoken)), cues = quietCues(p);
    const speed = this.engine.speechSpeed ?? 1;
    const attempts = this.engine.deterministic ? 1 : GUARD_ATTEMPTS;
    const first = Number.isSafeInteger(p.seed) && (p.seed as number) >= 0 ? (p.seed as number) : GUARD_SEED;
    const misfires: GuardMisfire[] = [];
    let samples = 0, rate = 0, seed = first;
    let spelled: string[] | undefined;
    for (let a = 0; a < attempts; a++) {
      seed = first + a * GUARD_RETRY_SEED_STEP;
      if (signal.aborted) return { samples, rate, aborted: true, seed, misfires, skipped: null, ...(spelled?.length ? { spelled } : {}) };
      const stop = new AbortController();
      const both = AbortSignal.any([signal, stop.signal]);
      const watch = new Watch(words, cues, (buf, at) => { if (!signal.aborted) { rate = at; samples += buf.length / 2; chunk(buf, at); } }, speed);
      const r = await this.engine.speak({ ...p, seed }, (pcm, at) => { if (!both.aborted && watch.take(pcm, at)) stop.abort(); }, both);
      if (r.rate) rate = rate || r.rate;
      if (r.spelled?.length) spelled = r.spelled;
      if (signal.aborted) return { samples, rate, aborted: true, seed, misfires, skipped: null, ...(spelled?.length ? { spelled } : {}) };
      if (!watch.misfire) { watch.end(); return { samples, rate: rate || r.rate, aborted: false, seed, misfires, skipped: null, ...(spelled?.length ? { spelled } : {}) }; }
      const m = { seed, ...watch.misfire };
      misfires.push(m);
      const retrying = a + 1 < attempts;
      this.o.onMisfire?.({ ...m, text: p.text, retrying });
    }
    const last = misfires[misfires.length - 1]?.reason ?? 'a misfire';
    return { samples, rate, aborted: false, seed, misfires, skipped: `The piece misfired ${misfires.length} ${misfires.length === 1 ? 'time' : 'times'} (last: ${last}) and was left out.`, ...(spelled?.length ? { spelled } : {}) };
  }
}
