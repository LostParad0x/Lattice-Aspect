import type { SpeechEngine } from './types.js';

/**
 * The brain's delivery line and the cues in its text (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package E; ported from
 * the proof's bench/talk/delivery.mjs and drama3.mjs). Every reply starts with "[delivery: amused and warm, light laugh]":
 * how the reply should be said. It is taken off the stream before anything is spoken or shown, however the deltas split
 * it, and reported so the page can show it small. It is never spoken. The brain may also write a cue inside its text,
 * "(laugh)" or "(sigh)"; each engine gets the delivery and those cues in its own form (CUE_FORMS), or not at all.
 */

/** The delivery used when the reply has none, or one that cannot be read. */
export const FALLBACK_DELIVERY = 'Warm, natural and conversational.';
/** A delivery line is a few words: an open bracket longer than this without "]" counts as malformed. */
export const MAX_HEAD = 240;
/** Characters of the delivery kept. */
export const MAX_DELIVERY = 160;
/** Characters of an inline cue (Drama 3's bracket at the start of each piece). */
export const MAX_CUE = 90;
/** Words of an audio tag ('tags' engines take short tags, "[amused and warm]"). */
export const MAX_TAG_WORDS = 3;

/** Where the delivery came from: the brain's own line, none at all, or a leading bracket that was not one. */
export type DeliverySource = 'brain' | 'missing' | 'malformed';

export interface Delivery {
  /** How to say the reply, in the brain's words, or FALLBACK_DELIVERY. */
  text: string;
  source: DeliverySource;
  /** What was taken off the reply's start (null when the delivery was missing). */
  raw: string | null;
}

export interface DeliveryParser {
  /** One delta of the reply; returns the text that may be spoken and shown (possibly ''), in order. */
  push(delta: string): string;
  /** The end of the reply: releases whatever is still held (an unclosed bracket counts as malformed). */
  flush(): string;
  /** The delivery is known (the reply's start has been seen). */
  readonly decided: boolean;
  /** The delivery once decided, else null. */
  readonly result: Delivery | null;
}

const tidy = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, MAX_DELIVERY);

/**
 * Takes the leading delivery line off a reply stream. Until the first non-space character is known nothing is
 * released. A reply that does not start with "[" passes through untouched (the delivery is missing). A leading bracket
 * is never released, whatever it holds: "[delivery: ...]" gives its words; any other bracket, or an empty one, is dropped
 * and the fallback used. A bracket left open past MAX_HEAD characters, or at the end of the reply, is malformed: the text
 * up to the first line break is dropped as the bracket line, or, with no line break, the open bracket and a "delivery:"
 * label. Spaces and line breaks between the bracket and the reply are not released.
 */
export function createDeliveryParser(): DeliveryParser {
  let head = '', decided = false, started = false, result: Delivery | null = null;
  const release = (t: string) => { if (!started) { t = t.replace(/^\s+/, ''); if (t) started = true; } return t; };
  const finish = (text: string | null, source: DeliverySource, raw: string | null) => { decided = true; head = ''; result = { text: text || FALLBACK_DELIVERY, source, raw }; };

  /** The text to release once the start is decided, or null while a bracket is still open. */
  function decide(atEnd: boolean): string | null {
    const lead = head.replace(/^\s+/, '');
    if (!lead) { if (atEnd) finish(null, 'missing', null); return atEnd ? '' : null; }
    if (lead[0] !== '[') { finish(null, 'missing', null); return lead; }
    const close = lead.indexOf(']');
    if (close >= 0) {
      const inside = lead.slice(1, close);
      const m = inside.match(/^\s*delivery\s*[:\-–]\s*([\s\S]+)$/i);
      const words = m?.[1] ? tidy(m[1].replace(/[[\]]/g, '')) : '';
      finish(words || null, words ? 'brain' : 'malformed', `[${inside}]`);
      return lead.slice(close + 1).replace(/^\s+/, '');
    }
    if (lead.length > MAX_HEAD || atEnd) {
      const nl = lead.indexOf('\n');
      const label = lead.match(/^\[\s*(delivery\s*[:\-–])?/i)?.[0] ?? '[';
      finish(null, 'malformed', nl >= 0 ? lead.slice(0, nl) : label);
      return (nl >= 0 ? lead.slice(nl + 1) : lead.slice(label.length)).replace(/^\s+/, '');
    }
    return null;
  }

  return {
    push(delta) {
      if (decided) return release(delta);
      head += delta;
      const out = decide(false);
      return out === null ? '' : release(out);
    },
    flush() { if (decided) return ''; return release(decide(true) ?? ''); },
    get decided() { return decided; },
    get result() { return result; },
  };
}

// ---------------------------------------------------------------- cues per engine

export type CueStyle = SpeechEngine['cues'];

/** The cues a brain may write in its text, in parentheses or brackets ("(laugh)", "[laughs]"), by the name each engine
 * that takes cues is given. Other parentheses are left alone. */
const TEXT_CUES: Array<{ name: string; match: RegExp }> = [
  { name: 'laughs', match: /[([]\s*(?:laugh|laughs|laughing|chuckle|chuckles|giggle|giggles)\s*[)\]]/gi },
  { name: 'sighs', match: /[([]\s*(?:sigh|sighs|sighing)\s*[)\]]/gi },
];

/** The delivery's words made fit for a bracket: no brackets or marks, one line, no closing full stop, lower case. */
const plain = (delivery: string) => delivery.replace(/[[\]()<>|]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').toLowerCase();

/** "amused and warm, light laugh in the voice" as Drama 3's inline cue: the whole, cut at a comma past MAX_CUE. */
export function inlineCue(delivery: string): string {
  const s = plain(delivery);
  if (s.length <= MAX_CUE) return s;
  const cut = s.slice(0, MAX_CUE), i = cut.lastIndexOf(',');
  return i > 20 ? cut.slice(0, i) : cut.replace(/\s+\S*$/, '');
}

/** The same as an audio tag: the first clause, at most MAX_TAG_WORDS words ("amused and warm"). */
export function audioTag(delivery: string): string {
  const first = plain(delivery).split(/[,;:]/)[0] ?? '';
  return first.trim().split(/\s+/).filter(Boolean).slice(0, MAX_TAG_WORDS).join(' ');
}

/**
 * How each kind of engine takes direction (SpeechEngine.cues), in one table: the cue put before each piece, made from
 * the delivery, and how a cue the brain wrote in its text is written for it.
 * - inline: Drama 3's free bracket before the text, "[amused and warm, light laugh]", and "[laughs]" in the text.
 * - tags: a provider's audio tags, short, "[amused and warm]" and "[laughs]".
 * - instructions: nothing in the text (the delivery goes in the request's `delivery`, for the engine's instruction); the
 *   cues are dropped and so is any other bracket, which a model that takes no cues would read aloud (2026-11-18).
 * - none: nothing; the cues are dropped from the spoken text (the delivery is still reported, as not applied), and so is
 *   any other bracket, as for instructions (2026-11-20: a Qwen3-TTS speaker with no "How to speak", acting cues off, and
 *   the other engine all get this style, and a loose cue, a "[1]" or a redaction marker was read aloud).
 * Both plain styles first say the scrubber's redaction marker ("[redacted api key]") as the word REDACTED_WORD, so the
 * owner hears that something was left out rather than nothing at all.
 */
export const CUE_FORMS: Record<CueStyle, { lead: (delivery: string) => string; cue: (name: string) => string }> = {
  inline: { lead: inlineCue, cue: (name) => `[${name}]` },
  tags: { lead: audioTag, cue: (name) => `[${name}]` },
  instructions: { lead: () => '', cue: () => '' },
  none: { lead: () => '', cue: () => '' },
};

/** Styles whose text carries no cue at all: a piece of cues alone says nothing, and no bracket reaches the engine. */
const PLAIN: ReadonlySet<CueStyle> = new Set<CueStyle>(['instructions', 'none']);
/** The secret redactor's markers (agents/redact.ts: "[redacted]", "[redacted api key]", "[redacted private key]"…). */
const REDACTED = /\[redacted\b[^\]\n]*\]/gi;
/** How a plain style says a redaction marker. */
export const REDACTED_WORD = 'redacted';

/** The text an engine is sent for one piece: its lead cue from the delivery, then the piece with the brain's cues in the
 * engine's form. '' when nothing is left to say (a piece of cues alone, for an engine that takes none). */
export function engineText(text: string, delivery: string, style: CueStyle): string {
  const form = CUE_FORMS[style];
  let body = text;
  for (const c of TEXT_CUES) body = body.replace(c.match, form.cue(c.name));
  if (PLAIN.has(style)) body = body.replace(REDACTED, ` ${REDACTED_WORD} `).replace(/\[[^\]\n]*\]/g, ' ');
  body = body.replace(/\s+/g, ' ').replace(/\s+([,.;:?!])/g, '$1').trim();
  if (!body || !/[\p{L}\p{N}]/u.test(body.replace(/\[[^\]]*\]/g, ''))) return PLAIN.has(style) ? '' : body;
  const lead = form.lead(delivery);
  return lead ? `[${lead}] ${body}` : body;
}
