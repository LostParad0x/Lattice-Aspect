import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { applyHunks, parseHunks, verifiedHunks } from '../orchestration/hunks.js';

/** Hunks come from git itself (`git diff -U0` between two blobs) and must rebuild files byte for byte. */
function gitHunks(a: Buffer, b: Buffer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-hunks-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), a); fs.writeFileSync(path.join(dir, 'b'), b);
    let out = '';
    try { out = execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'diff', '--no-index', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', 'a', 'b'], { cwd: dir, windowsHide: true }).toString('latin1'); }
    catch (e) { out = ((e as { stdout?: Buffer }).stdout ?? Buffer.alloc(0)).toString('latin1'); }
    return parseHunks(out);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const B = (s: string) => Buffer.from(s, 'utf8');

it('rebuilds the teammate\'s file exactly from every hunk, and applies any subset to the base', () => {
  const base = B('one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n');
  const after = B('ONE\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\n');
  const hunks = gitHunks(base, after);
  expect(hunks).toHaveLength(2);
  expect(verifiedHunks(base, after, hunks)).toBe(true);
  expect(applyHunks(base, hunks, new Set([hunks[0]!.id])).toString()).toBe('ONE\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n');
  expect(applyHunks(base, hunks, new Set([hunks[1]!.id])).toString()).toBe('one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\n');
  expect(applyHunks(base, hunks, new Set()).equals(base)).toBe(true);
});

it('keeps CRLF line endings, a missing final newline and non-ASCII bytes exactly', () => {
  const base = Buffer.concat([B('alpha\r\nbeta\r\n'), Buffer.from([0xe9, 0x74, 0xe9]), B('\r\ngamma\r\ndelta')]);
  const after = Buffer.concat([B('alpha\r\nBETA\r\n'), Buffer.from([0xe9, 0x74, 0xe9]), B('\r\ngamma\r\ndelta\r\nepsilon')]);
  const hunks = gitHunks(base, after);
  expect(verifiedHunks(base, after, hunks)).toBe(true);
  const firstOnly = applyHunks(base, hunks, new Set([hunks[0]!.id]));
  expect(firstOnly.equals(Buffer.concat([B('alpha\r\nBETA\r\n'), Buffer.from([0xe9, 0x74, 0xe9]), B('\r\ngamma\r\ndelta')]))).toBe(true);
});

it('handles insertion at the start, deletion of every line and a file that gains its final newline', () => {
  for (const [a, b] of [['x\ny\n', 'new\nx\ny\n'], ['x\ny\n', ''], ['x\ny', 'x\ny\n'], ['', 'only\n'], ['a\nb\nc\n', 'a\nc\n']] as const) {
    const base = B(a), after = B(b), hunks = gitHunks(base, after);
    expect(verifiedHunks(base, after, hunks)).toBe(true);
    expect(applyHunks(base, hunks, new Set(hunks.map(h => h.id))).equals(after)).toBe(true);
  }
});

it('refuses hunks that do not match the base instead of guessing', () => {
  const hunks = gitHunks(B('a\nb\n'), B('a\nB\n'));
  expect(() => applyHunks(B('a\nc\n'), hunks, new Set(hunks.map(h => h.id)))).toThrow(/does not match/);
});
