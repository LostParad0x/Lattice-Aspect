import { createHash } from 'node:crypto';
import { LIVE_EDIT_MAX_BYTES, type IndentationStyle, type NewlineStyle, type TextEncodingName, type TextFormat, type VersionedOnlyReason } from '../../../shared/collab/documents.js';

/**
 * Text fidelity for shared documents (BRIEF 7.1: "preserve encoding, newline, indentation"). A file is read into the
 * text the collaborative document holds and written back byte for byte. Anything that cannot make that round trip
 * exactly (binary, an encoding this cannot read safely, a file larger than the live editor supports) is classified as
 * versioned-only with a reason, and is never live-edited, so a round trip can never corrupt it.
 *
 * What the document holds: for a file with one newline style (LF or CRLF) the text with LF line ends, because the editor
 * works in LF; the CRLF goes back on when the text is written. A file with mixed or lone-CR line ends keeps its exact
 * characters, since there is no single style to restore, and is reported as `mixed` so the page can say so.
 */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Whether text holds no lone surrogate: only such text has an exact UTF-8 form (a file, a Yjs update, a hash). */
export const isWellFormed = (text: string): boolean => !LONE_SURROGATE.test(text);

/**
 * SHA-256 of text in UTF-8. Defined only for well-formed text: UTF-8 turns a lone surrogate into U+FFFD, so two
 * different texts would share a hash. Every way into a document refuses lone surrogates, so a throw here is a bug.
 */
export function textHash(text: string): string {
  if (!isWellFormed(text)) throw new TypeError('text with a lone surrogate has no faithful hash');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
export const bytesHash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export type DecodedText =
  | { kind: 'text'; text: string; format: TextFormat }
  | { kind: 'versioned-only'; reason: VersionedOnlyReason; detail: string };

const BOM_UTF8 = [0xef, 0xbb, 0xbf], BOM_LE = [0xff, 0xfe], BOM_BE = [0xfe, 0xff];
const startsWith = (b: Uint8Array, sig: number[]): boolean => b.byteLength >= sig.length && sig.every((v, i) => b[i] === v);

function swap16(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.byteLength);
  for (let i = 0; i + 1 < bytes.byteLength; i += 2) { out[i] = bytes[i + 1]!; out[i + 1] = bytes[i]!; }
  return out;
}

/** The newline style of raw text: LF, CRLF, mixed (any combination, or a lone CR), or none. */
export function detectNewline(text: string): NewlineStyle {
  let lf = 0, crlf = 0, cr = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13) { if (text.charCodeAt(i + 1) === 10) { crlf++; i++; } else cr++; }
    else if (c === 10) lf++;
  }
  if (cr > 0 || (lf > 0 && crlf > 0)) return 'mixed';
  if (crlf > 0) return 'crlf';
  return lf > 0 ? 'lf' : 'none';
}

/** Indentation: tabs, spaces (with the commonest step), mixed, or none, from the lines' leading whitespace. */
export function detectIndentation(text: string): IndentationStyle {
  let tabs = 0, spaces = 0;
  const steps = new Map<number, number>();
  let previous = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const lead = /^[ \t]*/.exec(line)![0];
    if (lead.startsWith('\t')) { tabs++; previous = 0; continue; }
    if (!lead) { previous = 0; continue; }
    spaces++;
    const step = Math.abs(lead.length - previous);
    if (step > 0 && step <= 8) steps.set(step, (steps.get(step) ?? 0) + 1);
    previous = lead.length;
  }
  if (!tabs && !spaces) return { kind: 'none', width: null };
  if (tabs && spaces) return { kind: tabs >= spaces * 4 || spaces >= tabs * 4 ? (tabs > spaces ? 'tabs' : 'spaces') : 'mixed', width: tabs > spaces ? null : commonest(steps) };
  return tabs ? { kind: 'tabs', width: null } : { kind: 'spaces', width: commonest(steps) };
}

function commonest(steps: Map<number, number>): number | null {
  let best: number | null = null, count = 0;
  for (const [step, n] of [...steps].sort((a, b) => a[0] - b[0])) if (n > count) { best = step; count = n; }
  return best;
}

/** The raw characters of a file, before newline handling, or the reason they cannot be read safely. */
function decodeRaw(bytes: Uint8Array): { ok: true; raw: string; encoding: TextEncodingName } | { ok: false; reason: VersionedOnlyReason; detail: string } {
  try {
    if (startsWith(bytes, BOM_UTF8)) return { ok: true, raw: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(3)), encoding: 'utf-8-bom' };
    if (startsWith(bytes, BOM_LE) || startsWith(bytes, BOM_BE)) {
      const le = startsWith(bytes, BOM_LE), body = bytes.subarray(2);
      if (body.byteLength % 2) return { ok: false, reason: 'unknown-encoding', detail: 'A UTF-16 file has an odd number of bytes.' };
      const raw = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(le ? body : swap16(body));
      return { ok: true, raw, encoding: le ? 'utf-16le-bom' : 'utf-16be-bom' };
    }
  } catch {
    return { ok: false, reason: 'unknown-encoding', detail: 'The file starts with a byte order mark but its text does not decode.' };
  }
  // Without a byte order mark only UTF-8 is read. A NUL byte is not text a person edits, and is how binary files and
  // UTF-16 without a mark show themselves, so it marks the file binary rather than risking a wrong guess.
  if (bytes.includes(0)) return { ok: false, reason: 'binary', detail: 'The file contains NUL bytes.' };
  try {
    return { ok: true, raw: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), encoding: 'utf-8' };
  } catch {
    return { ok: false, reason: 'unknown-encoding', detail: 'The file is not valid UTF-8 and has no byte order mark.' };
  }
}

function encodeRaw(raw: string, encoding: TextEncodingName): Uint8Array {
  switch (encoding) {
    case 'utf-8': return new Uint8Array(Buffer.from(raw, 'utf8'));
    case 'utf-8-bom': return new Uint8Array(Buffer.concat([Buffer.from(BOM_UTF8), Buffer.from(raw, 'utf8')]));
    case 'utf-16le-bom': return new Uint8Array(Buffer.concat([Buffer.from(BOM_LE), Buffer.from(raw, 'utf16le')]));
    case 'utf-16be-bom': return new Uint8Array(Buffer.concat([Buffer.from(BOM_BE), Buffer.from(swap16(new Uint8Array(Buffer.from(raw, 'utf16le'))))]));
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

/**
 * Reads a file's bytes into the document's text and its format. The round trip is proved, not assumed: the text is
 * written back with `encodeText` and compared byte for byte, and a file that does not come back identical is
 * versioned-only (`round-trip`).
 */
export function decodeText(bytes: Uint8Array, maxBytes = LIVE_EDIT_MAX_BYTES): DecodedText {
  if (bytes.byteLength > maxBytes) return { kind: 'versioned-only', reason: 'too-large', detail: `The file is ${bytes.byteLength} bytes; the live editor supports up to ${maxBytes}.` };
  const raw = decodeRaw(bytes);
  if (!raw.ok) return { kind: 'versioned-only', reason: raw.reason, detail: raw.detail };
  const newline = detectNewline(raw.raw);
  const text = newline === 'crlf' ? raw.raw.replace(/\r\n/g, '\n') : raw.raw;
  const format: TextFormat = { encoding: raw.encoding, newline, finalNewline: /\n$/.test(text), indentation: detectIndentation(text) };
  if (!sameBytes(encodeText(text, format), bytes)) return { kind: 'versioned-only', reason: 'round-trip', detail: 'The file does not come back byte for byte after decoding.' };
  return { kind: 'text', text, format };
}

/**
 * Writes the document's text back in the file's own encoding and newline style. For a CRLF file every line end (LF,
 * CRLF or a lone CR) is written as CRLF, so the file on disk is uniform even if a CR reached the text.
 */
export function encodeText(text: string, format: Pick<TextFormat, 'encoding' | 'newline'>): Uint8Array {
  return encodeRaw(format.newline === 'crlf' ? text.replace(/\r\n?|\n/g, '\r\n') : text, format.encoding);
}

/** Whether a document with this format holds LF text (every style but `mixed`), and so never a CR. */
export const heldAsLf = (format: Pick<TextFormat, 'newline'> | null): boolean => format?.newline !== 'mixed';

/** Text as an LF-held document takes it: CRLF and lone CR become LF. */
export const toLf = (text: string): string => text.replace(/\r\n?/g, '\n');

/**
 * Whether a file's new contents changed encoding or newline style. The caller records the new format, so the next write
 * does not silently put the old one back.
 */
export function formatChanged(before: TextFormat, after: TextFormat): boolean {
  return before.encoding !== after.encoding || before.newline !== after.newline;
}
