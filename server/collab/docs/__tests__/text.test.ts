import { describe, expect, it } from 'vitest';
import { LIVE_EDIT_MAX_BYTES } from '../../../../shared/collab/documents.js';
import { decodeText, detectIndentation, detectNewline, encodeText } from '../text.js';

const bytes = (...parts: Array<string | number[]>): Uint8Array => new Uint8Array(Buffer.concat(parts.map((p) => typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p))));
const utf16 = (text: string, be: boolean): Uint8Array => {
  const le = Buffer.from(text, 'utf16le');
  if (be) for (let i = 0; i + 1 < le.length; i += 2) { const x = le[i]!; le[i] = le[i + 1]!; le[i + 1] = x; }
  return new Uint8Array(Buffer.concat([Buffer.from(be ? [0xfe, 0xff] : [0xff, 0xfe]), le]));
};

function roundTrip(input: Uint8Array) {
  const d = decodeText(input);
  if (d.kind !== 'text') throw new Error(`not text: ${d.reason}`);
  expect(Buffer.from(encodeText(d.text, d.format)).equals(Buffer.from(input))).toBe(true);
  return d;
}

describe('text fidelity', () => {
  it('keeps each encoding byte for byte: UTF-8 with and without a BOM, UTF-16 LE and BE with a BOM', () => {
    const sample = 'const π = "ünïcødé 🚀";\nreturn π;\n';
    expect(roundTrip(bytes(sample)).format.encoding).toBe('utf-8');
    expect(roundTrip(bytes([0xef, 0xbb, 0xbf], sample)).format.encoding).toBe('utf-8-bom');
    expect(roundTrip(utf16(sample, false)).format.encoding).toBe('utf-16le-bom');
    expect(roundTrip(utf16(sample, true)).format.encoding).toBe('utf-16be-bom');
    expect(roundTrip(bytes([0xef, 0xbb, 0xbf], sample)).text.startsWith('const')).toBe(true);
  });

  it('holds CRLF files as LF text and writes CRLF back; mixed endings are reported and kept exactly', () => {
    const crlf = roundTrip(bytes('a\r\nb\r\nc\r\n'));
    expect(crlf.format.newline).toBe('crlf');
    expect(crlf.text).toBe('a\nb\nc\n');
    expect(encodeText(`${crlf.text}d\n`, crlf.format)).toEqual(bytes('a\r\nb\r\nc\r\nd\r\n'));
    const mixed = roundTrip(bytes('a\r\nb\nc\rd'));
    expect(mixed.format.newline).toBe('mixed');
    expect(mixed.text).toBe('a\r\nb\nc\rd');
    expect(roundTrip(bytes('a\nb\n')).format.newline).toBe('lf');
    expect(roundTrip(bytes('one line')).format.newline).toBe('none');
    expect(roundTrip(utf16('x\r\ny\r\n', true)).format.newline).toBe('crlf');
  });

  it('reports the final newline and the indentation', () => {
    expect(roundTrip(bytes('a\n')).format.finalNewline).toBe(true);
    expect(roundTrip(bytes('a')).format.finalNewline).toBe(false);
    expect(roundTrip(bytes('a\r\n')).format.finalNewline).toBe(true);
    expect(detectIndentation('f() {\n  a;\n  if (x) {\n    b;\n  }\n}\n')).toEqual({ kind: 'spaces', width: 2 });
    expect(detectIndentation('f() {\n    a;\n        b;\n}\n')).toEqual({ kind: 'spaces', width: 4 });
    expect(detectIndentation('f() {\n\ta;\n\t\tb;\n}\n')).toEqual({ kind: 'tabs', width: null });
    expect(detectIndentation('a\n\tb\n  c\n')).toEqual({ kind: 'mixed', width: 2 });
    expect(detectIndentation('a\nb\n')).toEqual({ kind: 'none', width: null });
    expect(detectNewline('')).toBe('none');
  });

  it('classifies what cannot be live-edited as versioned-only with a reason, never as text', () => {
    const png = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    expect(decodeText(png)).toMatchObject({ kind: 'versioned-only', reason: 'binary' });
    expect(decodeText(bytes([0x63, 0xff, 0xfe, 0x64]))).toMatchObject({ kind: 'versioned-only', reason: 'unknown-encoding' });
    expect(decodeText(bytes('caf', [0xe9]))).toMatchObject({ kind: 'versioned-only', reason: 'unknown-encoding' });
    // UTF-16 without a byte order mark shows as NUL bytes: never guessed.
    expect(decodeText(new Uint8Array(Buffer.from('abc', 'utf16le')))).toMatchObject({ kind: 'versioned-only', reason: 'binary' });
    expect(decodeText(bytes([0xff, 0xfe, 0x61]))).toMatchObject({ kind: 'versioned-only', reason: 'unknown-encoding' });
    expect(decodeText(bytes([0xff, 0xfe, 0x00, 0xd8]))).toMatchObject({ kind: 'versioned-only', reason: 'unknown-encoding' });
    const big = new Uint8Array(LIVE_EDIT_MAX_BYTES + 1).fill(0x61);
    expect(decodeText(big)).toMatchObject({ kind: 'versioned-only', reason: 'too-large' });
    expect(decodeText(new Uint8Array(LIVE_EDIT_MAX_BYTES).fill(0x61)).kind).toBe('text');
  });

  it('an empty file is text', () => {
    expect(roundTrip(new Uint8Array(0)).text).toBe('');
  });
});
