/**
 * Splits the brain's streamed text into speakable pieces (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package E; ported
 * from the proof's bench/talk/splitter.mjs). The first piece, when START_EARLY is on, ends at the first sentence end, or at
 * an earlier comma, semicolon or colon once it has at least FIRST_PIECE_MIN_WORDS words; a short whole sentence ("Sure.")
 * is still cut, so starting early is never later than whole sentences. Later pieces, and the first with START_EARLY off,
 * are whole sentences. A boundary counts once the next character (a space) has arrived, or at once when the mark closes
 * the text so far right after a letter, a closing bracket or a quote (measured in the proof: waiting for the next delta
 * cost 270 ms on a Claude turn); after a digit it waits, so "3.5" is never cut. flush() releases what is left.
 *
 * Longer pieces (`group`, Settings' "longer pieces" for speech.cpp, 2026-11-18): the first piece is cut exactly as above,
 * so the start is as quick; after it, whole sentences are held and let go together once GROUP_SENTENCES of them are held
 * or they reach GROUP_CHARS characters, at flush() with whatever is left, or when the mouth calls release() (the brain went
 * to a tool, or the voice would otherwise fall quiet). Each piece is one request to the engine, and speech.cpp carries the
 * voice's way of speaking within a request (its own chunks of about 300 bytes are each prompted with the chunks before),
 * not between requests. A sentence longer than GROUP_CHARS is still one piece by itself.
 *
 * Whole thoughts (`minWords`, Settings' "whole thoughts", 2026-11-18, the owner: "short phrases sound stiff"): no early clause
 * cut, and the first piece is held too; a held piece goes once it has MIN_PIECE_WORDS words (the first at once then, the
 * later ones once GROUP_SENTENCES or GROUP_CHARS is also reached), so no piece shorter than that is made unless it is the
 * reply's last (flush) or the mouth lets it go at a tool call. `short` says the held text is under the minimum, so the
 * mouth does not let it go only because the voice would run dry.
 */

/** The first piece ends at the first comma once it has FIRST_PIECE_MIN_WORDS words (the proof's aid 3). */
export const START_EARLY = true;
export const FIRST_PIECE_MIN_WORDS = 4;
/** Longer pieces: at most this many sentences in one piece after the first. */
export const GROUP_SENTENCES = 3;
/** Longer pieces: a piece is let go once its sentences reach this many characters (under speech.cpp's 300-byte chunk with
 * a cue before it, so a usual piece is one chunk of the engine's). */
export const GROUP_CHARS = 200;
/** Whole thoughts: the fewest words in a piece that is not the reply's last. */
export const MIN_PIECE_WORDS = 8;

/** Which rule ended a piece: the early first clause, a first or later sentence, sentences held together (longer pieces),
 * or what flush() released. */
export type PieceKind = 'first-clause' | 'first-sentence' | 'sentence' | 'group' | 'whole' | 'rest';

export interface SplitterOptions {
  early?: boolean;
  minFirstWords?: number;
  /** Longer pieces after the first (see above); off gives each sentence its own piece. */
  group?: boolean;
  /** Whole thoughts: the fewest words in a piece that is not the last (0, the default: no minimum). Holds the first
   * piece too; pass it with `group` and `early: false`. */
  minWords?: number;
  onPiece(text: string, kind: PieceKind): void;
}

export interface Splitter {
  push(delta: string): void;
  flush(): void;
  /** Lets go at once of the sentences held for a longer piece (nothing when none are held). */
  release(): void;
  /** Whole sentences are held for a longer piece. Never true without `group`. */
  readonly held: boolean;
  /** What is held, as it would be spoken ('' when nothing is). */
  readonly heldText: string;
  /** Something is held and it has fewer words than `minWords` (never true without a minimum). */
  readonly short: boolean;
  /** Pieces released so far. */
  readonly pieces: number;
}

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
/** Markdown marks are not spoken; runs of space become one. */
const clean = (s: string) => s.replace(/[*#`_~]+/g, '').replace(/\s+/g, ' ').trim();

export function createSplitter({ early = START_EARLY, minFirstWords = FIRST_PIECE_MIN_WORDS, group = false, minWords = 0, onPiece }: SplitterOptions): Splitter {
  let buf = '', count = 0, held = '', heldSentences = 0;
  const emit = (text: string, kind: PieceKind) => { const t = clean(text); if (t) { count++; onPiece(t, kind); } };
  const release = () => { const t = held, kind: PieceKind = count === 0 ? 'first-sentence' : 'group'; held = ''; heldSentences = 0; emit(t, kind); };
  function scan() {
    for (;;) {
      const first = count === 0 && early;
      const re = first ? /[,;:.?!](?=\s|$)/g : /[.?!](?=\s|$)/g;
      let m: RegExpExecArray | null, cut = -1;
      while ((m = re.exec(buf))) {
        const end = m.index + 1;
        if (end === buf.length && !/[\p{L})'"’”]/u.test(buf[m.index - 1] ?? '')) continue;
        if (first && /[,;:]/.test(m[0]) && words(buf.slice(0, end)) < minFirstWords) continue;
        cut = end; break;
      }
      if (cut < 0) return;
      const sentence = buf.slice(0, cut);
      buf = buf.slice(cut);
      if (group && (count > 0 || minWords > 0)) {
        held += sentence;
        heldSentences++;
        if (words(held) >= minWords && (count === 0 || heldSentences >= GROUP_SENTENCES || clean(held).length >= GROUP_CHARS)) release();
        continue;
      }
      const kind: PieceKind = count === 0 ? (first && /[,;:]/.test(sentence[sentence.length - 1] ?? '') ? 'first-clause' : 'first-sentence') : 'sentence';
      emit(sentence, kind);
    }
  }
  return {
    push(delta) { buf += delta; scan(); },
    flush() { const rest = held + buf; held = ''; heldSentences = 0; buf = ''; emit(rest, count === 0 ? 'whole' : 'rest'); },
    release() { if (held) release(); },
    get held() { return held !== ''; },
    get heldText() { return clean(held); },
    get short() { return held !== '' && words(held) < minWords; },
    get pieces() { return count; },
  };
}
