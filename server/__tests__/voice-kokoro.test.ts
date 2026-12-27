import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KOKORO_CURATED_VOICES, KOKORO_SPEAKER_IDS, KOKORO_UNTRIED_NOTE, DEFAULT_VOICE_TALK } from '../../shared/voice.js';
import { AUDIOCPP_16GB_WARNING, AUDIOCPP_24GB_WARNING, CPU_KOKORO_CARD_NAME, KOKORO_RELEASE, planVoiceSetup, type VoiceSetupInputs, type VoiceSetupReport } from '../../shared/voice-setup.js';
import { KOKORO_TECH_LEXICON_FILE, KOKORO_TECH_WORDS, KOKORO_TOKENS, findInvalidTechLexiconTokens } from '../voice/talk/speech/kokoro-tech-lexicon.js';
import {
  KOKORO_LEXICON_RULE_VERSION, KOKORO_SYNTH_CHUNK_CHARS, clearKokoroVocabCache, deriveSafeInflections,
  ensureKokoroCmudictLexiconFile, ensureKokoroInflectionLexiconFile, ensureKokoroInflectionLexiconFileResult,
  findKokoroOovWords, integerToWords, loadKokoroVocab, normalizeForKokoro, prepareKokoroLexicons, splitKokoroSynthSegments, yearToWords,
} from '../voice/talk/speech/kokoro-text.js';
import { KokoroEngine, generateKokoroAudio, clearKokoroCache, ensureKokoroTechLexiconFile, kokoroLifecycleStateForTest, kokoroProblem, pcm16ToWav, resolveKokoroSpeakerId } from '../voice/talk/speech/kokoro.js';
import { Mouth } from '../voice/talk/mouth.js';
import { SpeechGuard } from '../voice/talk/speech/guard.js';
import { SetupDownloader } from '../voice/setup-download.js';
import type { ModelLibrary } from '../local/models.js';
import type { ModuleId } from '../../shared/modules.js';
import { KOKORO_CODING_CORPUS } from './fixtures/kokoro-coding-corpus.js';
import { call, testApp } from './helpers.js';

/**
 * Kokoro-82M zero-skipped-words proof, SpeechGuard (N1), hash/minus fixes (N2–N3), input-vs-output completeness (N4),
 * non-Latin/diacritic/512B handling, placement, unpack (zero GPL espeak-ng-data), and engine tests (2026-11-27).
 */

/**
 * Independent fixed English vocabulary (NEVER derived from `KOKORO_CODING_CORPUS`) so fallback & zero-OOV checks
 * genuinely exercise the lexicon and letter-by-letter fallback rather than circularly whitelisting corpus words.
 */
const INDEPENDENT_ENGLISH_VOCAB: ReadonlySet<string> = new Set([
  ...KOKORO_TECH_WORDS,
  // All 26 single letters (guaranteed present in lexicon-us-en.txt)
  ...'abcdefghijklmnopqrstuvwxyz'.split(''),
  // Spoken numbers, units, connectors, and ~150 common everyday words
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
  'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety',
  'hundred', 'thousand', 'million', 'billion', 'trillion', 'hundreds', 'thousands', 'tens',
  'forties', 'seventies', 'eighties', 'nineties', 'oh', 'flag', 'dash', 'return', 'error', 'buffer', 'size', 'tail', 'marker',
  'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
  'point', 'dot', 'slash', 'port', 'version', 'drive', 'percent', 'dollars', 'dollar', 'caret', 'about', 'minus', 'plus',
  'and', 'or', 'to', 'from', 'by', 'at', 'hash', 'times', 'strict', 'not', 'equals', 'greater', 'less', 'than', 'equal',
  'is', 'are', 'have', 'will', 'would', 'am', 'per', 'frames', 'pixels', 'seconds', 'minutes', 'hours', 'bytes',
  'gigabytes', 'megabytes', 'kilobytes', 'terabytes', 'gibibytes', 'mebibytes', 'kibibytes', 'tebibytes',
  'milliseconds', 'microseconds', 'nanoseconds', 'hertz', 'kilohertz', 'megahertz', 'gigahertz',
  'megabits', 'gigabits', 'kilobits', 'text', 'bin', 'zip', 'tar', 'go', 'log', 'key', 'sharp', 'view',
  'the', 'a', 'an', 'of', 'in', 'on', 'for', 'with', 'that', 'this', 'it', 'be', 'as', 'you', 'we', 'they',
  'can', 'all', 'before', 'after', 'only', 'when', 'if', 'no', 'yes', 'so', 'up', 'out', 'run', 'runs', 'check',
  'voice', 'audio', 'speech', 'model', 'files', 'file', 'server', 'card', 'local', 'code', 'test', 'tests',
  'archive', 'defaced', 'sign', 'wait', 'let', 'me', 'pull', 'exact', 'line', 'setup', 'touch', 'two', 'changed',
  'shared', 'free', 'display', 'panel', 'settings', 'work', 'working', 'download', 'new', 'pass', 'passes',
  'small', 'drama', 'instead', 'done', 'fix', 'push', 'start', 'real', 'call', 'want', 'ahead', 'cafe', 'naive',
  'strasse', 'lodz', 'non', 'latin', 'apache', 'llama', 'express', 'next', 'node', 'pdf', 'face', 'late', 'mid',
  'early', 'classic', 'retro', 'nothing', 'emit', 'heavy', 'commit', 'landed', 'hello', 'world', 'home', 'end',
]);

/** Known whole-word spoken expansions for abbreviations/extensions/units used by the in-order completeness check (Q5). */
const SPOKEN_SYNONYMS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  txt: [['text']],
  jpg: [['jpeg']],
  vue: [['view']],
  yml: [['yaml']],
  v: [['version'], ['v']],
  b: [['bytes'], ['billion'], ['b']],
  s: [['seconds'], ['s']],
  sec: [['seconds']],
  min: [['minutes']],
  mins: [['minutes']],
  hr: [['hours']],
  hrs: [['hours']],
  ms: [['milliseconds'], ['ms']],
  us: [['microseconds'], ['us']],
  ns: [['nanoseconds'], ['ns']],
  gb: [['gb'], ['gigabytes']],
  gib: [['gib'], ['gibibytes']],
  mb: [['mb'], ['megabytes']],
  mib: [['mib'], ['mebibytes']],
  kb: [['kb'], ['kilobytes']],
  kib: [['kib'], ['kibibytes']],
  tb: [['tb'], ['terabytes']],
  tib: [['tib'], ['tebibytes']],
  hz: [['hz'], ['hertz']],
  khz: [['khz'], ['kilohertz']],
  mhz: [['mhz'], ['megahertz']],
  ghz: [['ghz'], ['gigahertz']],
  mbps: [['mbps'], ['megabits', 'per', 'second']],
  gbps: [['gbps'], ['gigabits', 'per', 'second']],
  kbps: [['kbps'], ['kilobits', 'per', 'second']],
  fps: [['fps'], ['frames', 'per', 'second']],
  px: [['px'], ['pixels']],
  x: [['x'], ['times'], ['by']],
  k: [['k'], ['thousand']],
  m: [['m'], ['million']],
  '1st': [['first']],
  '2nd': [['second']],
  '3rd': [['third']],
  '4th': [['fourth']],
  '5th': [['fifth']],
  '6th': [['sixth']],
  '7th': [['seventh']],
  '8th': [['eighth']],
  '9th': [['ninth']],
  '10th': [['tenth']],
};

const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'] as const;

/** Finds a whole-word contiguous sequence `seq` in `outWords` at or after `from`, returning the next cursor or -1. */
function findWholeWordSeq(outWords: readonly string[], seq: readonly string[], from: number): number {
  if (!seq.length) return from;
  for (let i = from; i <= outWords.length - seq.length; i++) {
    let ok = true;
    for (let j = 0; j < seq.length; j++) {
      if (outWords[i + j] !== seq[j]) { ok = false; break; }
    }
    if (ok) return i + seq.length;
  }
  return -1;
}

/** Finds consecutive whole words in `outWords` (from `from`) whose concatenation equals `target` (never matching a substring inside a larger word). */
function findWholeWordConcat(outWords: readonly string[], target: string, from: number): number {
  for (let i = from; i < outWords.length; i++) {
    let acc = '';
    for (let j = i; j < outWords.length && acc.length < target.length; j++) {
      acc += outWords[j]!;
      if (acc === target) return j + 1;
      if (!target.startsWith(acc)) break;
    }
  }
  return -1;
}

/** Returns all valid whole-word spoken forms for a raw numeric token (integer, comma-number, year, digit-by-digit, decade, 256->two fifty six). */
function expectedNumberCandidates(rawDigits: string): string[][] {
  const clean = rawDigits.replace(/,/g, '');
  const cands: string[][] = [];
  cands.push(integerToWords(clean).split(' ').filter(Boolean));
  cands.push([...clean].map((d) => DIGIT_WORDS[Number(d)]!));
  if (/^0\d$/.test(clean)) cands.push(integerToWords(String(Number(clean))).split(' ').filter(Boolean));
  if (/^(?:19|20)\d{2}$/.test(clean)) cands.push(yearToWords(Number(clean)).split(' ').filter(Boolean));
  if (clean === '256') cands.push(['two', 'fifty', 'six']);
  if (clean === '1990') cands.push(['nineteen', 'nineties']);
  if (clean === '1980') cands.push(['nineteen', 'eighties']);
  if (clean === '2000') cands.push(['two', 'thousands']);
  if (clean === '2020') cands.push(['twenty', 'twenties']);
  const decMap: Record<string, string> = { '20': 'twenties', '30': 'thirties', '40': 'forties', '50': 'fifties', '60': 'sixties', '70': 'seventies', '80': 'eighties', '90': 'nineties' };
  if (decMap[clean]) cands.push([decMap[clean]!]);
  return cands;
}

/**
 * Strict in-order, whole-word completeness check (Q5): walks EVERY meaningful token in `raw` (words including 1–2 letter
 * words, numbers, git hashes, ordinals, and non-Latin runs) strictly left-to-right and verifies it appears as whole word(s)
 * in `normalized` at or after the previous token's cursor. Never uses substring matching (so dropped `"not"` fails even
 * when `"nothing"` appears, dropped/truncated numbers fail, and truncated tails fail).
 */
export function assertInOrderCompleteness(raw: string, normalized: string): void {
  const outWords = normalized.toLowerCase().replace(/[,.:;!?]+/g, ' ').split(/\s+/).filter(Boolean);
  const cleanRaw = raw
    .replace(/\u00DF/g, 'ss').replace(/\u1E9E/g, 'SS')
    .replace(/\u0141/g, 'L').replace(/\u0142/g, 'l')
    .replace(/\u00D8/g, 'O').replace(/\u00F8/g, 'o')
    .replace(/\u00C6/g, 'AE').replace(/\u00E6/g, 'ae')
    .replace(/\u0152/g, 'OE').replace(/\u0153/g, 'oe')
    .replace(/\u0110/g, 'D').replace(/\u0111/g, 'd')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/```[A-Za-z0-9_-]*\n?/g, ' ')
    .replace(/```/g, ' ');

  let cursor = 0;

  // Tokenize raw input left-to-right into: non-Latin runs, hex literals, 40/64-char SHAs, short hex SHAs,
  // ordinals, comma-formatted numbers, plain numbers, and alphabetic words (incl. contractions).
  const tokenRe = /(?:[^\p{ASCII}\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u2032\u00AB\u00BB\u00D7\u2190\u2192\s]+(?:\s+[^\p{ASCII}\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u2032\u00AB\u00BB\u00D7\u2190\u2192\s]+)*)|0x[0-9a-fA-F]+|\b(?=(?:[a-f]*\d){2})(?=[0-9a-f]*[a-f])[0-9a-f]{40}(?:[0-9a-f]{24})?\b|\b(?=(?:[a-f]*\d){2})(?=[0-9a-f]*[a-f])[0-9a-f]{7,12}\b|\b(?:ipv[46]|int[48]|fp(?:16|32)|bf16|utf8|sha(?:256|512))\b|\b\d+(?:st|nd|rd|th)\b|\b\d{1,3}(?:,\d{3})+\b|\d+|[A-Za-z]+(?:'[A-Za-z]+)?/giu;

  for (const m of cleanRaw.matchAll(tokenRe)) {
    const rawTok = m[0];
    // 1. Non-Latin script run
    if (/[^\p{ASCII}]/u.test(rawTok)) {
      if (/\p{L}/u.test(rawTok)) {
        const next = findWholeWordSeq(outWords, ['non', 'latin', 'text'], cursor);
        if (next < 0) throw new Error(`non-Latin run "${rawTok}" disappeared in order from "${normalized}" (cursor=${cursor})`);
        cursor = next;
      }
      continue;
    }
    // 2. Hex literal `0x...`
    if (/^0x[0-9a-f]+$/i.test(rawTok)) {
      const spelled = ['zero', 'x', ...[...rawTok.slice(2).toLowerCase()].map((c) => (c >= '0' && c <= '9' ? DIGIT_WORDS[Number(c)]! : c))];
      const next = findWholeWordSeq(outWords, spelled, cursor);
      if (next < 0) throw new Error(`hex literal "${rawTok}" disappeared in order from "${normalized}" (cursor=${cursor})`);
      cursor = next;
      continue;
    }
    // 3. Full 40/64-char SHA (first 8 hex chars) or short 7-12 char SHA (all chars)
    if (/^(?=(?:[a-f]*\d){2})(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}$/.test(rawTok)) {
      const shown = rawTok.length >= 40 ? rawTok.slice(0, 8) : rawTok;
      const spelled = [...shown].map((c) => (c >= '0' && c <= '9' ? DIGIT_WORDS[Number(c)]! : c));
      const next = findWholeWordSeq(outWords, spelled, cursor);
      if (next < 0) throw new Error(`git hash "${rawTok}" disappeared in order from "${normalized}" (cursor=${cursor})`);
      cursor = next;
      continue;
    }
    // 4. Ordinals (`1st`, `2nd`, `3rd`)
    if (/^\d+(?:st|nd|rd|th)$/i.test(rawTok)) {
      const low = rawTok.toLowerCase();
      const syns = SPOKEN_SYNONYMS[low] ?? [];
      let next = -1;
      for (const s of syns) { next = findWholeWordSeq(outWords, s, cursor); if (next >= 0) break; }
      if (next < 0) throw new Error(`ordinal "${rawTok}" disappeared in order from "${normalized}" (cursor=${cursor})`);
      cursor = next;
      continue;
    }
    // 5. Numeric tokens (comma-grouped or plain digits)
    if (/^\d[\d,]*$/.test(rawTok)) {
      let next = -1;
      for (const cand of expectedNumberCandidates(rawTok)) {
        next = findWholeWordSeq(outWords, cand, cursor);
        if (next >= 0) break;
      }
      if (next < 0) throw new Error(`number "${rawTok}" disappeared or was truncated in "${normalized}" (cursor=${cursor})`);
      cursor = next;
      continue;
    }
    // 6. Alphabetic words & contractions (whole-word only, in order!)
    const low = rawTok.toLowerCase();
    // Skip decade plural suffix `s` when directly attached to a decade (`1990s`, `90s`) — already consumed by the decade token
    if (low === 's' && m.index !== undefined && m.index > 0 && /\d/.test(cleanRaw[m.index - 1] ?? '')) {
      const nextSec = findWholeWordSeq(outWords, ['seconds'], cursor);
      if (nextSec >= 0) cursor = nextSec;
      continue;
    }
    // Direct whole-word match (or contraction expansion like `isn't` -> `is not`, `server's` -> `server is`)
    let next = findWholeWordSeq(outWords, [low], cursor);
    if (next < 0 && low.includes("'")) {
      const [left, right] = low.split("'");
      if (right === 't' && left?.endsWith('n')) {
        const base = left.slice(0, -1);
        const baseEnd = findWholeWordConcat(outWords, base, cursor);
        if (baseEnd >= 0) {
          const notEnd = findWholeWordSeq(outWords, ['not'], baseEnd);
          if (notEnd >= 0) next = notEnd;
        }
      } else if (left && right) {
        const suffixMap: Record<string, string> = { re: 'are', ve: 'have', ll: 'will', d: 'would', m: 'am', s: 'is' };
        const baseEnd = findWholeWordConcat(outWords, left, cursor);
        if (baseEnd >= 0) {
          const expandedSuffix = suffixMap[right];
          next = expandedSuffix ? findWholeWordSeq(outWords, [expandedSuffix], baseEnd) : baseEnd;
          if (next < 0 && right === 's') next = findWholeWordSeq(outWords, ['s'], baseEnd);
        }
      }
    }
    if (next < 0 && SPOKEN_SYNONYMS[low]) {
      for (const syn of SPOKEN_SYNONYMS[low]!) {
        next = findWholeWordSeq(outWords, syn, cursor);
        if (next >= 0) break;
      }
    }
    if (next < 0) next = findWholeWordConcat(outWords, low.replace(/'/g, ''), cursor);
    if (next < 0) throw new Error(`input word "${rawTok}" disappeared in order from "${normalized}" (cursor=${cursor})`);
    cursor = next;
  }
}

const tmpDirs: string[] = [];
afterEach(() => {
  clearKokoroVocabCache();
  clearKokoroCache();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

describe('Kokoro-82M zero-skipped-words corpus, rule table, & Q1–Q5 fixes', () => {
  it('commits >= 100 coding sentences, drops ZERO words against an independent vocab, and passes in-order whole-word completeness (N4/Q5)', () => {
    expect(KOKORO_CODING_CORPUS.length).toBeGreaterThanOrEqual(100);
    const drops: Array<{ index: number; sentence: string; normalized: string; oov: string[] }> = [];
    for (let i = 0; i < KOKORO_CODING_CORPUS.length; i++) {
      const sentence = KOKORO_CODING_CORPUS[i]!;
      const res = normalizeForKokoro(sentence, INDEPENDENT_ENGLISH_VOCAB);
      expect(res.text.trim().length, `sentence #${i + 1} became empty`).toBeGreaterThan(0);
      const oov = findKokoroOovWords(res.text, INDEPENDENT_ENGLISH_VOCAB);
      if (oov.length) drops.push({ index: i + 1, sentence, normalized: res.text, oov });
      assertInOrderCompleteness(sentence, res.text);
    }
    expect(drops).toEqual([]);
  });

  /**
   * Executable rule table mirroring `docs/voice/KOKORO-SPEECH-RULES.md` (every token kind, settled reading, and Q2–Q4 edge case).
   * Adding a new rule or catching a misreading starts here so regressions are caught by tests rather than by ear.
   */
  const KOKORO_RULE_TABLE: ReadonlyArray<readonly [string, string, string]> = [
    ['special Latin ß', 'Straße', 'strasse'],
    ['special Latin Ł', 'Łódź', 'lodz'],
    ['diacritics', 'café naïve', 'cafe naive'],
    ['non-Latin Cyrillic', 'Привет мир', 'non latin text'],
    ['non-Latin CJK inline', 'Hello 你好世界 world', 'hello non latin text world'],
    ['Q2: list with newlines', 'Done:\n- one\n- two', 'done: one, two'],
    ['Q2: list collapsed by splitter', 'Done: - one - two', 'done: one, two'],
    ['Q2: prose spaced dash', 'Kokoro - the small voice', 'kokoro, the small voice'],
    ['Q2: spaced numeric range with unit', '8 - 12 GB', 'eight to twelve gb'],
    ['Q2: en-dash numeric range', '8–12 GB', 'eight to twelve gb'],
    ['Q2: tight numeric range', '0-53', 'zero to fifty three'],
    ['Q2: spaced numeric subtraction', '10 - 3 equals 7', 'ten minus three equals seven'],
    ['Q2: spaced variable subtraction', 'x - y', 'x minus y'],
    ['Q2: spaced var minus number', 'n - 1', 'n minus one'],
    ['Q3: tight minus after letter n-1', 'n-1', 'n minus one'],
    ['Q3: tight minus after letter x-1', 'x-1', 'x minus one'],
    ['unary negative integer', '-1', 'minus one'],
    ['unary negative decimal', 'Return -42.5 on error', 'return minus forty two point five on error'],
    ['settled: CLI double-dash flag', '--flag', 'dash dash flag'],
    ['settled: CLI multi-word flag', 'tsc --noEmit --with-heavy', 'tsc dash dash no emit dash dash with heavy'],
    ['settled: tight letter compound x-y', 'x-y', 'x y'],
    ['settled: lone dash never silent', '-', 'dash'],
    ['settled: ISO date 2026-11-27', '2026-11-27', 'twenty twenty six, eleven, twenty seven'],
    ['settled: ISO date 1999-01-05', '1999-01-05', 'nineteen ninety nine, one, five'],
    ['Q4: 4-digit decade 1990s', '1990s', 'nineteen nineties'],
    ['Q4: 4-digit decade 2020s', '2020s', 'twenty twenties'],
    ['Q4: 4-digit decade 2000s', '2000s', 'two thousands'],
    ['Q4: context decade "the 90s"', 'the 90s', 'the nineties'],
    ['Q4: context decade "late 80s"', 'late 80s', 'late eighties'],
    ['Q4: apostrophe decade \'90s', "'90s", 'nineties'],
    ['Q4: plain seconds unit 30s stays seconds', '30s', 'thirty seconds'],
    ['512B is bytes not billion', 'Buffer size is 512B', 'buffer size is five hundred twelve bytes'],
    ['model param size stays billion', 'Drama-35B-A3B', 'drama thirty five billion a three billion'],
    ['N2: plain 9-digit number not hash', 'The archive is 349886476 bytes', 'the archive is three hundred forty nine million eight hundred eighty six thousand four hundred seventy six bytes'],
    ['N2: hex-letter word + later digits', 'The defaced 123 sign', 'the defaced one hundred twenty three sign'],
    ['hex-looking word with 1 digit (face2face)', 'face2face', 'face two face'],
    ['short 8-char git SHA', 'Commit ab9eae87 landed', 'commit a b nine e a e eight seven landed'],
    ['9-char git SHA keeps all 9 chars', 'Commit ab9eae87f landed', 'commit a b nine e a e eight seven f landed'],
    ['short hex hash with word prefix stays hash', 'add1234', 'a d d one two three four'],
    ['short hex hash preserves leading zeros', 'cafe0012', 'c a f e zero zero one two'],
    ['full 40-char git SHA speaks 8-char prefix', '9a01354d04ab6eb521bc9cdfc56ab6824c474af2', 'nine a zero one three five four d'],
    ['hex literal 0x1f', '0x1f', 'zero x one f'],
    ['glued equals spoken aloud', 'x=5', 'x equals five'],
    ['glued caret spoken aloud', 'a^b', 'a caret b'],
    ['glued dollar identifier spoken aloud', '$HOME', 'dollar home'],
    ['glued trailing percent spoken aloud', 'created%', 'created percent'],
  ];

  it('matches every row of docs/voice/KOKORO-SPEECH-RULES.md with zero OOV words', () => {
    for (const [label, input, expected] of KOKORO_RULE_TABLE) {
      const res = normalizeForKokoro(input, INDEPENDENT_ENGLISH_VOCAB);
      expect(res.text, `rule "${label}" (${JSON.stringify(input)})`).toBe(expected);
      expect(findKokoroOovWords(res.text, INDEPENDENT_ENGLISH_VOCAB), `OOV in rule "${label}"`).toEqual([]);
    }
  });

  it('Q5: in-order whole-word completeness catches dropped words beside superstrings, dropped numbers, truncated N2 numbers, and Q1 tail drops', () => {
    // 1. Substring false-pass guard: "not" dropped even though "nothing" appears later MUST fail
    expect(() => assertInOrderCompleteness('do not touch nothing', 'do touch nothing')).toThrow(/not/);
    // 2. Dropped number MUST fail
    expect(() => assertInOrderCompleteness('Return 42 files', 'return files')).toThrow(/42/);
    // 3. Original N2 truncated number (349886476 cut to 8 digits) MUST fail
    expect(() => assertInOrderCompleteness('The archive is 349886476 bytes', 'the archive is three four nine eight eight six four seven bytes')).toThrow(/349886476/);
    // 4. Q1 truncated tail MUST fail
    expect(() => assertInOrderCompleteness('start ' + 'voice '.repeat(800) + 'tail marker end', 'start ' + 'voice '.repeat(800).trim())).toThrow(/tail/);
  });

  it('Q1: never silently truncates a 5,000-character piece without sentence breaks, normalizes linearly, and splits into short synthesis segments', () => {
    const longNoPeriods = 'start ' + 'voice '.repeat(850) + 'tail marker end';
    expect(longNoPeriods.length).toBeGreaterThan(5_000);
    const t0 = performance.now();
    const res = normalizeForKokoro(longNoPeriods, INDEPENDENT_ENGLISH_VOCAB);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(res.text.startsWith('start ')).toBe(true);
    expect(res.text.endsWith('tail marker end')).toBe(true);
    expect(findKokoroOovWords(res.text, INDEPENDENT_ENGLISH_VOCAB)).toEqual([]);
    assertInOrderCompleteness(longNoPeriods, res.text);

    const segments = splitKokoroSynthSegments(res.text, KOKORO_SYNTH_CHUNK_CHARS);
    expect(segments.length).toBeGreaterThan(10);
    expect(segments.every((seg) => seg.length <= KOKORO_SYNTH_CHUNK_CHARS)).toBe(true);
    expect(segments.join(' ')).toBe(res.text);
  });

  it('N4: unconditionally validates every phoneme in lexicon-tech-en.txt against Kokoro tokens and fails loudly on missing lexicon folder', () => {
    expect(KOKORO_TOKENS.length).toBe(114);
    expect(findInvalidTechLexiconTokens()).toEqual([]);

    // Missing lexicon folder MUST throw instead of returning silently
    const missing = path.join(os.tmpdir(), `aos-kokoro-missing-${Date.now()}`);
    expect(() => loadKokoroVocab(missing)).toThrow(/Kokoro lexicon not found/);
  });

  it('never writes lexicon-tech-en.txt into a scanned/user folder on read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-kokoro-readonly-'));
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'lexicon-us-en.txt'), 'hello h ə l o\n');
    const techPath = ensureKokoroTechLexiconFile(dir);
    expect(fs.existsSync(path.join(dir, KOKORO_TECH_LEXICON_FILE))).toBe(false);
    expect(fs.existsSync(techPath)).toBe(true);
    expect(path.resolve(techPath)).not.toBe(path.resolve(dir, KOKORO_TECH_LEXICON_FILE));
  });
});

describe('N1 + speed/determinism: SpeechGuard sizes duration from Kokoro’s expanded spoken text and speed', () => {
  const tone = (seconds: number, rate = 24_000) => {
    const len = Math.round(seconds * rate);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) out[i] = Math.sin((2 * Math.PI * 440 * i) / rate) * 0.25;
    return out;
  };

  it('does NOT misfire or skip a sentence whose expanded paths/extensions exceed the raw word-count limit (5.89 s for 6 raw words)', async () => {
    const misfires: string[] = [];
    const engine = new KokoroEngine({
      folder: 'C:\\fake\\kokoro',
      speaker: 'af_heart',
      vocab: INDEPENDENT_ENGLISH_VOCAB,
      synthesize: async () => ({ samples: tone(5.89), sampleRate: 24_000 }),
    });
    const guarded = new SpeechGuard(engine, { onMisfire: (m) => misfires.push(m.reason) });
    let bytesOut = 0;
    const res = await guarded.speak(
      { text: 'Two files changed: shared/voice-setup.ts and server/voice/setup.ts.', voice: 'af_heart' },
      (pcm) => { bytesOut += pcm.length; },
      new AbortController().signal,
    );
    expect(res.skipped).toBeNull();
    expect(res.misfires).toEqual([]);
    expect(misfires).toEqual([]);
    expect(bytesOut).toBeGreaterThan(24_000 * 5.8 * 2);
  });

  it('scales the duration ceiling for speed 0.5 so slow Kokoro speech does NOT misfire', async () => {
    const engine = new KokoroEngine({
      folder: 'C:\\fake\\kokoro',
      speaker: 'af_heart',
      speed: 0.5,
      vocab: INDEPENDENT_ENGLISH_VOCAB,
      // 8 words -> at speed 1.0 limit is 8*0.6 + 2 = 6.8 s; at speed 0.5 limit is 8*1.2 + 2 = 11.6 s -> 10.2 s passes!
      synthesize: async () => ({ samples: tone(10.2), sampleRate: 24_000 }),
    });
    const guarded = new SpeechGuard(engine);
    const res = await guarded.speak(
      { text: 'The local voice runs on your processor now.', voice: 'af_heart' },
      () => undefined,
      new AbortController().signal,
    );
    expect(res.skipped).toBeNull();
    expect(res.misfires).toEqual([]);
  });

  it('catches a genuine runaway Kokoro output in 1 deterministic attempt without wasting a duplicate retry', async () => {
    let synthCalls = 0;
    const engine = new KokoroEngine({
      folder: 'C:\\fake\\kokoro',
      speaker: 'af_heart',
      vocab: INDEPENDENT_ENGLISH_VOCAB,
      synthesize: async () => {
        synthCalls += 1;
        return { samples: tone(18), sampleRate: 24_000 };
      },
    });
    const guarded = new SpeechGuard(engine);
    const res = await guarded.speak(
      { text: 'All good.', voice: 'af_heart' },
      () => undefined,
      new AbortController().signal,
    );
    expect(res.skipped).toContain('misfired 1 time');
    expect(res.misfires).toHaveLength(1);
    expect(synthCalls).toBe(1);
  });
});

describe('Kokoro-82M placement in Voice setup (all hardware tiers + 24 GB + unreadable hardware)', () => {
  const GIB = 1024 ** 3;
  const emptyScan = {
    at: '2026-11-27T00:00:00Z', tookMs: 5,
    vad: [], asr: [], speechcppPrograms: [], speechcppModels: [], speechcppVoices: [],
    audiocppFolders: [], audiocppPackages: [], audiocppVoices: [], kokoroFolders: [], notes: [],
  };
  const baseInputs = (overrides: Partial<VoiceSetupInputs> = {}): VoiceSetupInputs => ({
    voiceOn: true,
    talkModule: true,
    path: 'talk',
    talk: structuredClone(DEFAULT_VOICE_TALK),
    cards: [],
    scan: emptyScan,
    here: { vad: false, asr: false, speechcppProgram: false, speechcppModel: false, speechcppVoice: false, audiocppFolder: false, audiocppModel: false, audiocppVoice: false, kokoroFolder: false },
    brains: { codex: [], claude: [] },
    localServers: [],
    localModels: true,
    downloads: true,
    offer: {
      program: { tag: 'v0.9.6', files: [{ name: 'a.zip', bytes: 282_519_671 }, { name: 'b.zip', bytes: 575_457_454 }] },
      package: { repo: 'Jmica/Drama-3-GGUF', revision: 'rev', file: 'drama-3-backbone-8bit-experts-Q4_K_S.gguf', bytes: 24_603_394_560 },
      kokoro: { file: KOKORO_RELEASE.file, bytes: KOKORO_RELEASE.bytes },
      hearing: { vad: { file: 'silero_vad.onnx', bytes: 643_854 }, asr: { file: 'parakeet.tar.bz2', bytes: 482_440_461 } },
    },
    folder: 'C:\\Users\\you\\Lattice Aspect\\Voice',
    space: { drive: 'C:', freeBytes: 200 * GIB },
    ...overrides,
  });

  it('32 GB + 16 GB multi-card PC: speech.cpp first on 32 GB with Kokoro lighter choice, Processor (CPU) · Kokoro-82M in picker, Kokoro first on 16 GB', () => {
    const cards = [
      { id: 'r9700', name: 'AMD Radeon AI PRO R9700', vendor: 'amd' as const, totalBytes: 31.9 * GIB, freeBytes: 31.4 * GIB, drivesDisplay: false },
      { id: '4080s', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia' as const, totalBytes: 16 * GIB, freeBytes: 13.5 * GIB, drivesDisplay: true },
    ];
    const p32 = planVoiceSetup(baseInputs({ cards }));
    expect(p32.card?.stepRequired).toBe(true);
    expect(p32.card?.cards.map((c) => c.name)).toContain(CPU_KOKORO_CARD_NAME);
    expect(p32.engine.id).toBe('speechcpp');
    expect(p32.engine.other).toBe('kokoro');

    const p16 = planVoiceSetup(baseInputs({ cards, choice: { card: 'NVIDIA GeForce RTX 4080 SUPER' } }));
    expect(p16.engine.id).toBe('kokoro');
    expect(p16.engine.other).toBe('audiocpp');
    expect(p16.voice?.chosen).toBe('af_heart');
    expect(p16.voice?.chosenName).toBe('Heart');

    const p16Audio = planVoiceSetup(baseInputs({ cards, choice: { card: 'NVIDIA GeForce RTX 4080 SUPER', engine: 'audiocpp' } }));
    expect(p16Audio.engine.id).toBe('audiocpp');
    expect(p16Audio.engine.warning).toBe(AUDIOCPP_16GB_WARNING);

    const pCpu = planVoiceSetup(baseInputs({ cards, choice: { card: CPU_KOKORO_CARD_NAME } }));
    expect(pCpu.engine.id).toBe('kokoro');
    expect(pCpu.downloadBytes).toBe(643_854 + 482_440_461 + KOKORO_RELEASE.bytes);
  });

  it('32 GB card alone: no card step, speech.cpp first, Kokoro as lighter choice; kept Kokoro setup stays unchanged', () => {
    const p32Only = planVoiceSetup(baseInputs({
      cards: [{ id: 'r9700', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', totalBytes: 31.9 * GIB, freeBytes: 31.4 * GIB, drivesDisplay: false }],
    }));
    expect(p32Only.card?.stepRequired).toBe(false);
    expect(p32Only.engine.id).toBe('speechcpp');
    expect(p32Only.engine.other).toBe('kokoro');

    // Kept Kokoro setup stays unchanged even on a 32 GB card
    const keptTalk = structuredClone(DEFAULT_VOICE_TALK);
    keptTalk.speech.engine = 'kokoro';
    keptTalk.speech.kokoro.folder = 'C:\\Voice\\kokoro\\kokoro-multi-lang-v1_0';
    keptTalk.ears.vadFolder = 'C:\\Voice\\hearing\\silero';
    keptTalk.ears.asrFolder = 'C:\\Voice\\hearing\\parakeet';
    const keptPlan = planVoiceSetup(baseInputs({
      cards: [{ id: 'r9700', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', totalBytes: 31.9 * GIB, freeBytes: 31.4 * GIB, drivesDisplay: false }],
      talk: keptTalk,
      here: { vad: true, asr: true, speechcppProgram: false, speechcppModel: false, speechcppVoice: false, audiocppFolder: false, audiocppModel: false, audiocppVoice: false, kokoroFolder: true },
    }));
    expect(keptPlan.state).toBe('ready');
    expect(keptPlan.engine.id).toBe('kokoro');
    expect(keptPlan.patch.talk.speech).toBeUndefined();
  });

  it('24 GB NVIDIA card: Kokoro first, and opting into audio.cpp shows the 24 GB untried warning (not the 16 GB wording)', () => {
    const p24 = planVoiceSetup(baseInputs({
      cards: [{ id: '4090', name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', totalBytes: 24 * GIB, freeBytes: 22 * GIB, drivesDisplay: false }],
    }));
    expect(p24.card?.stepRequired).toBe(false);
    expect(p24.engine.id).toBe('kokoro');
    expect(p24.engine.other).toBe('audiocpp');

    const p24Audio = planVoiceSetup(baseInputs({
      cards: [{ id: '4090', name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', totalBytes: 24 * GIB, freeBytes: 22 * GIB, drivesDisplay: false }],
      choice: { engine: 'audiocpp' },
    }));
    expect(p24Audio.engine.id).toBe('audiocpp');
    expect(p24Audio.engine.warning).toBe(AUDIOCPP_24GB_WARNING);
    expect(p24Audio.engine.warning).not.toBe(AUDIOCPP_16GB_WARNING);
  });

  it('8 GB RTX 3070 and CPU-only PC: Kokoro on CPU with NO card step (~833 MB download) and explicit untried disclosure', () => {
    const p8 = planVoiceSetup(baseInputs({
      cards: [{ id: '3070', name: 'NVIDIA GeForce RTX 3070', vendor: 'nvidia', totalBytes: 8 * GIB, freeBytes: 7.2 * GIB, drivesDisplay: true }],
    }));
    expect(p8.state).toBe('offer');
    expect(p8.engine.id).toBe('kokoro');
    expect(p8.card?.stepRequired).toBe(false);
    expect(p8.voice?.options[0]?.id).toBe('af_heart');
    expect(p8.voice?.options[0]?.name).toBe('Heart');
    expect(p8.voice?.options[0]?.previewable).toBe(false);
    expect(p8.downloadBytes).toBe(643_854 + 482_440_461 + KOKORO_RELEASE.bytes);
    expect(p8.engine.needs).toContain('Untried on an 8 GB card PC');
    expect(p8.card?.memoryNote).toContain(KOKORO_UNTRIED_NOTE);

    const pNoGpu = planVoiceSetup(baseInputs({ cards: [] }));
    expect(pNoGpu.state).toBe('offer');
    expect(pNoGpu.engine.id).toBe('kokoro');
    expect(pNoGpu.card).toBeUndefined();
    expect(pNoGpu.downloadBytes).toBe(643_854 + 482_440_461 + KOKORO_RELEASE.bytes);
  });

  it('unreadable hardware through GET /api/voice/setup never hangs and offers Kokoro-82M on CPU', async () => {
    const t = testApp({
      modulesOn: ['voice', 'voice-talk', 'local-models'] as ModuleId[],
      voice: {
        engine: () => { throw new Error('no call here'); },
        talk: { inspect: async () => ({ state: 'gone' }) },
        setup: {
          hardware: async () => { throw new Error('WMI unavailable'); },
          scanRoots: [],
          drive: async () => ({ drive: 'C:', freeBytes: 200 * GIB }),
          brains: { list: () => [], get: () => undefined, locate: () => ({ missing: [] }), locateAsync: async () => ({ missing: [] }) } as never,
          ownSpeechServer: async () => false,
        },
      },
    });
    try {
      const got = await call(t.app, 'GET', '/api/voice/setup');
      expect(got.status).toBe(200);
      const r = got.json as VoiceSetupReport;
      expect(r.plan.state).toBe('offer');
      expect(r.plan.engine.id).toBe('kokoro');
      expect(r.plan.engine.why).toContain('WMI unavailable');
    } finally {
      await t.ctx.voice!.stop();
    }
  });
});

describe('Kokoro-82M unpack excludes GPL espeak-ng-data and writes lexicon-tech-en.txt', () => {
  it('deletes espeak-ng-data before renaming into place and writes lexicon-tech-en.txt', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-kokoro-unpack-'));
    tmpDirs.push(root);
    const stage = path.join(root, 'stage', 'kokoro-multi-lang-v1_0');
    fs.mkdirSync(path.join(stage, 'espeak-ng-data', 'lang'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'model.onnx'), 'onnx-weights');
    fs.writeFileSync(path.join(stage, 'voices.bin'), 'voices-bin');
    fs.writeFileSync(path.join(stage, 'tokens.txt'), 'a 43\n');
    fs.writeFileSync(path.join(stage, 'lexicon-us-en.txt'), 'hello h ə l o\n');
    fs.writeFileSync(path.join(stage, 'lexicon-gb-en.txt'), 'hello h ə l o\n');
    fs.writeFileSync(path.join(stage, 'espeak-ng-data', 'phontab'), 'gpl-data-must-be-removed');
    fs.writeFileSync(path.join(stage, 'espeak-ng-data', 'lang', 'en'), 'gpl-lang');

    const archive = path.join(root, 'kokoro-multi-lang-v1_0.tar.bz2');
    const tarExe = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(tarExe, ['-c', '-j', '-f', archive, '-C', path.join(root, 'stage'), 'kokoro-multi-lang-v1_0']);
    const buf = fs.readFileSync(archive);
    const sha256 = createHash('sha256').update(buf).digest('hex');

    const dest = path.join(root, 'voice');
    const downloadsDir = path.join(dest, 'kokoro', '.downloads');
    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.copyFileSync(archive, path.join(downloadsDir, 'kokoro-multi-lang-v1_0.tar.bz2'));

    const fakeLib = {
      reserveTransfer: () => 'tok',
      releaseTransfer: () => undefined,
      fetchedView: () => null,
      stopReserved: () => undefined,
    } as unknown as ModelLibrary;

    let placedFolder = '';
    const dl = new SetupDownloader({
      library: () => fakeLib,
      kokoro: { repo: 'k2-fsa/sherpa-onnx', tag: 'tts-models', file: 'kokoro-multi-lang-v1_0.tar.bz2', bytes: buf.length, sha256, folder: 'kokoro-multi-lang-v1_0' },
      releases: { fetch: async () => Response.json({ tag_name: 'tts-models', published_at: '2024-01-01T00:00:00Z', draft: false, prerelease: false, assets: [{ name: 'kokoro-multi-lang-v1_0.tar.bz2', size: buf.length, digest: `sha256:${sha256}`, browser_download_url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2' }] }) },
      drive: async () => ({ drive: 'C:', freeBytes: 50 * 1024 ** 3 }),
      done: (facts) => { placedFolder = facts.kokoroFolder ?? ''; },
    });

    dl.start([{
      id: 'package', engine: 'kokoro', name: 'Kokoro-82M (CPU voice)',
      role: 'Voice model (processor only)', runsOn: 'CPU (processor)',
      bytes: buf.length, from: 'github.com/k2-fsa/sherpa-onnx', to: path.join(dest, 'kokoro', 'kokoro-multi-lang-v1_0'),
    }], dest);
    await dl.settled();

    expect(dl.view()?.state).toBe('done');
    expect(placedFolder).toBe(path.join(dest, 'kokoro', 'kokoro-multi-lang-v1_0'));
    expect(fs.existsSync(path.join(placedFolder, 'espeak-ng-data'))).toBe(false);
    expect(fs.existsSync(path.join(placedFolder, 'model.onnx'))).toBe(true);
    expect(fs.existsSync(path.join(placedFolder, 'lexicon-us-en.txt'))).toBe(true);
    expect(fs.existsSync(path.join(placedFolder, KOKORO_TECH_LEXICON_FILE))).toBe(true);
    expect(fs.readFileSync(path.join(placedFolder, KOKORO_TECH_LEXICON_FILE), 'utf8')).toContain("that's");
  });
});

describe('Kokoro audio in the desktop process', () => {
  it('requests copied PCM for a sample, streamed synthesis and the synchronous fallback', async () => {
    const audio = { samples: new Float32Array([0.25, -0.25]), sampleRate: 24_000 };
    const request = { text: 'hello', sid: 2, speed: 1.1 };
    const generate = vi.fn(() => audio);
    const generateAsync = vi.fn(async (input: { enableExternalBuffer: false; onProgress?: (a: { samples: Float32Array; progress: number }) => number | void }) => {
      if (input.enableExternalBuffer !== false) throw new Error('TTS settlement failed');
      input.onProgress?.({ ...audio, progress: 1 });
      return audio;
    });
    const progress = vi.fn(() => 1);
    const native = { generate, generateAsync };
    expect(await generateKokoroAudio(native, request)).toBe(audio);
    expect(generateAsync).toHaveBeenCalledWith({ ...request, enableExternalBuffer: false });
    expect(await generateKokoroAudio(native, request, progress)).toBe(audio);
    expect(progress).toHaveBeenCalledWith({ ...audio, progress: 1 });
    expect(generate).not.toHaveBeenCalled();
    expect(await generateKokoroAudio({ generate }, request)).toBe(audio);
    expect(generate).toHaveBeenCalledWith({ ...request, enableExternalBuffer: false });
  });
});

describe('KokoroEngine and speaker resolution', () => {
  it('resolves verified speaker IDs with Heart first, normalizes text, and outputs 24 kHz PCM16 / WAV', async () => {
    expect(KOKORO_CURATED_VOICES[0]).toMatchObject({ id: 'af_heart', sid: 3, name: 'Heart' });
    expect(KOKORO_SPEAKER_IDS.bf_emma).toBe(21);
    expect(resolveKokoroSpeakerId('af_heart')).toBe(3);
    expect(resolveKokoroSpeakerId('bf_emma')).toBe(21);
    expect(resolveKokoroSpeakerId('unknown_voice')).toBe(3);
    expect(kokoroProblem({ folder: '', speaker: 'af_heart', speed: 1 })).toContain('Choose the folder holding Kokoro-82M');

    const seen: Array<{ text: string; sid: number; speed: number }> = [];
    const engine = new KokoroEngine({
      folder: 'C:\\fake\\kokoro',
      speaker: 'af_heart',
      speed: 1,
      vocab: INDEPENDENT_ENGLISH_VOCAB,
      synthesize: async (text, sid, speed) => {
        seen.push({ text, sid, speed });
        return { samples: new Float32Array([0, 0.5, -0.5, 1]), sampleRate: 24_000 };
      },
    });
    expect(await engine.health()).toBeNull();
    expect((await engine.voices())[0]?.id).toBe('af_heart');

    const chunks: Buffer[] = [];
    const res = await engine.speak(
      { text: 'Wait a second—let me check the GPU!', voice: 'af_heart' },
      (pcm, rate) => {
        expect(rate).toBe(24_000);
        chunks.push(pcm);
      },
      new AbortController().signal,
    );
    expect(res).toEqual({ samples: 4, rate: 24_000, aborted: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.sid).toBe(3);
    expect(seen[0]?.text).not.toContain('—');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.length).toBe(8);
    const wav = pcm16ToWav(chunks[0]!, 24_000);
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.length).toBe(44 + 8);
    engine.close(0);
    expect(kokoroLifecycleStateForTest().activeCalls).toBe(0);
  });

  it('serializes overlapping speak() calls through withKokoroLock and stops promptly between segments on barge-in abort', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const seenSegments: string[] = [];
    const ac = new AbortController();

    const engine = new KokoroEngine({
      folder: 'C:\\fake\\kokoro',
      speaker: 'af_heart',
      vocab: INDEPENDENT_ENGLISH_VOCAB,
      synthesize: async (seg) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        seenSegments.push(seg);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        // Abort after first segment of the long piece to prove barge-in skips remaining segments
        if (seenSegments.length === 1) ac.abort();
        return { samples: new Float32Array(240), sampleRate: 24_000 };
      },
    });

    const longText = 'voice '.repeat(200); // > 1,000 chars -> multiple 280-char segments
    const [r1, r2] = await Promise.all([
      engine.speak({ text: longText, voice: 'af_heart' }, () => undefined, ac.signal),
      engine.speak({ text: 'Done.', voice: 'af_heart' }, () => undefined, new AbortController().signal),
    ]);
    expect(maxInFlight).toBe(1);
    expect(r1.aborted).toBe(true);
    expect(seenSegments.length).toBe(2); // 1st segment of longText (aborted before 2nd), then 'done.'
    expect(r2.aborted).toBe(false);
    engine.close(0);
  });

  it('honors keepWarmMinutes on close() and never leaks activeCalls if closed before assignment', async () => {
    vi.useFakeTimers();
    try {
      const e1 = new KokoroEngine({
        folder: 'C:\\fake\\kokoro',
        vocab: INDEPENDENT_ENGLISH_VOCAB,
        synthesize: async () => ({ samples: new Float32Array(10), sampleRate: 24_000 }),
      });
      await e1.health();
      expect(kokoroLifecycleStateForTest().activeCalls).toBe(1);
      // Ending a call with keepWarmMinutes = 5 decrements activeCalls immediately and arms warm timer
      e1.close(5);
      expect(kokoroLifecycleStateForTest().activeCalls).toBe(0);
      expect(kokoroLifecycleStateForTest().warmTimerActive).toBe(true);
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 10);
      expect(kokoroLifecycleStateForTest().warmTimerActive).toBe(false);

      // Closing before health() finishes must not leak activeCalls
      const e2 = new KokoroEngine({
        folder: 'C:\\fake\\kokoro',
        vocab: INDEPENDENT_ENGLISH_VOCAB,
        synthesize: async () => ({ samples: new Float32Array(10), sampleRate: 24_000 }),
      });
      e2.close(0);
      await e2.health();
      expect(kokoroLifecycleStateForTest().activeCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('V10 & R1–R3: CMUdict dictionary, safe last-resort derivation, cache keys, unwritable temp fallback, and spelled diagnostics', () => {
  it('R1: bundled BSD-2-Clause CMUdict delta supplies real inflections ("created", "opened", "explained", etc.) with 100% valid Kokoro tokens and zero folder writes', () => {
    const inflections = ['created', 'opens', 'renamed', 'reloaded', 'enables', 'disables', 'verifies', 'validated', 'tries', 'listened', 'copied', 'copies', 'denied', 'explained', 'mentioned', 'interrupts', 'expired', 'queried'];
    for (const w of inflections) {
      const r = normalizeForKokoro(`I ${w} the file.`, INDEPENDENT_ENGLISH_VOCAB);
      expect(r.text).toContain(w);
      expect(r.spelledWords).toEqual([]);
      expect(findKokoroOovWords(r.text, INDEPENDENT_ENGLISH_VOCAB)).toEqual([]);
    }

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-kokoro-cmu-cache-'));
    tmpDirs.push(cacheDir);
    const cmu = ensureKokoroCmudictLexiconFile({ cacheDir });
    expect(cmu.path).toBeTruthy();
    expect(cmu.degradedReason).toBeUndefined();
    const cmuText = fs.readFileSync(cmu.path!, 'utf8');
    expect(cmuText).toContain('\ncreated ');
    expect(cmuText).toContain('\nopened ');
    expect(cmuText).toContain('\nexplained ');
    expect(cmuText).toContain('\nmentioned ');
    // Spot-check CMUdict entries all use valid Kokoro tokens
    const valid = new Set<string>(KOKORO_TOKENS);
    for (const line of cmuText.split(/\r?\n/).slice(0, 500)) {
      if (!line.trim()) continue;
      const [, ...ph] = line.trim().split(/\s+/);
      for (const sym of ph) expect(valid.has(sym), `invalid CMUdict token ${sym} in "${line}"`).toBe(true);
    }

    // Minimal mock lexicon-us-en.txt without CMUdict: last-resort derivation still works safely without writing into folder
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-kokoro-inflect-'));
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'lexicon-us-en.txt'), [
      'create k ɹ i ˈ A t',
      'bake b ˈ A k',
      'try t ɹ ˈ I',
      'open ˈ O p ə n',
      'and æ n d',
      'the ð ə',
      'file f ˈ I l',
    ].join('\n') + '\n');
    const filesBefore = fs.readdirSync(dir);
    const inflectPath = ensureKokoroInflectionLexiconFile(dir, { cacheDir, cmudictPath: null });
    expect(inflectPath).toBeTruthy();
    expect(fs.readdirSync(dir)).toEqual(filesBefore);
    const content = fs.readFileSync(inflectPath!, 'utf8');
    expect(content).toContain('creates ');
    expect(content).toContain('baked ');
    expect(content).toContain('tried ');
    expect(content).not.toContain('thes ');
    const vocab = loadKokoroVocab(dir, { cacheDir });
    expect(vocab.has('created')).toBe(true);
    expect(vocab.has('opened')).toBe(true);
    const out = normalizeForKokoro('I created and opened the file.', vocab);
    expect(out.text).toBe('i created and opened the file.');
    expect(out.spelledWords).toEqual([]);
  });

  it('R1: deriveSafeInflections never replaces dictionary forms, fixes voiceless /s, ʃ, ʧ/ -> /t/, handles -ie, and blocks ambiguous CVC/-e pairs', () => {
    const stems = new Map<string, string>([
      ['tap', 't ˈ æ p'],
      ['tape', 't ˈ A p'],
      ['rat', 'ɹ ˈ æ t'],
      ['rate', 'ɹ ˈ A t'],
      ['car', 'k ˈ ɑ ɹ'],
      ['care', 'k ˈ ɛ ɹ'],
      ['cod', 'k ˈ ɑ d'],
      ['code', 'k ˈ O d'],
      ['hop', 'h ˈ ɑ p'],
      ['hope', 'h ˈ O p'],
      ['pie', 'p ˈ I'],
      ['die', 'd ˈ I'],
      ['tie', 't ˈ I'],
      ['fix', 'f ˈ ɪ k s'],
      ['push', 'p ˈ ʊ ʃ'],
      ['cache', 'k ˈ æ ʃ'],
      ['index', 'ˈ ɪ n d ɛ k s'],
      ['watch', 'w ˈ ɑ ʧ'],
      ['rebase', 'ɹ i b ˈ A s'],
    ]);
    const existing = new Set<string>(['tap', 'rat', 'car', 'cod', 'hop', 'pie', 'die', 'tie', 'fix', 'push', 'cache', 'index', 'watch', 'rebase', 'rebased']);
    const derived = new Map(deriveSafeInflections(stems, existing).map((l) => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)]));
    // Never replaces any form already in `existing`
    expect(derived.has('rebased')).toBe(false);
    // Ambiguous CVC / -e / -ie collisions are NEVER mis-derived
    for (const bad of ['taped', 'taping', 'rated', 'rating', 'caring', 'coded', 'coding', 'hoping', 'hoped', 'ping', 'ding', 'ting']) {
      expect(derived.has(bad), `ambiguous form "${bad}" must not be derived`).toBe(false);
    }
    // -ie stems produce -ying cleanly (not ding/ting)
    expect(derived.get('dying')).toBe('d ˈ I ɪ ŋ');
    expect(derived.get('tying')).toBe('t ˈ I ɪ ŋ');
    // Voiceless s, ʃ, ʧ take /t/ for -ed (never /d/)
    expect(derived.get('fixed')).toBe('f ˈ ɪ k s t');
    expect(derived.get('pushed')).toBe('p ˈ ʊ ʃ t');
    expect(derived.get('cached')).toBe('k ˈ æ ʃ t');
    expect(derived.get('indexed')).toBe('ˈ ɪ n d ɛ k s t');
    expect(derived.get('watched')).toBe('w ˈ ɑ ʧ t');
  });

  it('R2: cache filename and vocab key include rule version and every input (GB lexicon and folder tech lexicon changes invalidate cache)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-kokoro-r2-'));
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-kokoro-r2-cache-'));
    tmpDirs.push(dir, cacheDir);
    fs.writeFileSync(path.join(dir, 'lexicon-us-en.txt'), 'hello h ə l ˈ O\n');
    fs.writeFileSync(path.join(dir, 'lexicon-gb-en.txt'), 'colour k ˈ ʌ l ə\n');
    const r1 = ensureKokoroInflectionLexiconFileResult(dir, { cacheDir });
    expect(r1.path).toContain(`lexicon-inflections-${KOKORO_LEXICON_RULE_VERSION}-`);
    // Changing GB lexicon MUST produce a new cache path and refresh loadKokoroVocab
    fs.writeFileSync(path.join(dir, 'lexicon-gb-en.txt'), 'colour k ˈ ʌ l ə\nfavour f ˈ A v ə\n');
    const r2 = ensureKokoroInflectionLexiconFileResult(dir, { cacheDir });
    expect(r2.path).toBeTruthy();
    expect(r2.path).not.toBe(r1.path);
    const v2 = loadKokoroVocab(dir, { cacheDir });
    expect(v2.has('favour')).toBe(true);
    // Adding/changing folder lexicon-tech-en.txt also invalidates the cache key
    fs.writeFileSync(path.join(dir, KOKORO_TECH_LEXICON_FILE), 'customterm k ˈ ʌ s t ə m\n');
    const r3 = ensureKokoroInflectionLexiconFileResult(dir, { cacheDir });
    expect(r3.path).toBeTruthy();
    expect(r3.path).not.toBe(r2.path);
    expect(loadKokoroVocab(dir, { cacheDir }).has('customterm')).toBe(true);
  });

  it('R3: an unwritable / file-blocked temp folder never breaks Kokoro; falls back cleanly to base lexicons and reports one startup notice', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-kokoro-r3-'));
    const blockerFile = path.join(dir, 'not-a-directory');
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'lexicon-us-en.txt'), 'hello h ə l ˈ O\nworld w ˈ ɜ ɹ l d\n');
    fs.writeFileSync(blockerFile, 'blocking file occupying cacheDir path');

    // Never throws when cacheDir is occupied by a regular file: still loads base lexicon + bundled CMUdict cleanly!
    const prep = prepareKokoroLexicons(dir, { cacheDir: blockerFile });
    expect(prep.files[0]).toBe(path.join(dir, 'lexicon-us-en.txt'));
    expect(prep.degradedReasons.length).toBeGreaterThan(0);
    expect(prep.vocab.has('hello')).toBe(true);
    expect(prep.vocab.has('created')).toBe(true);

    const engine = new KokoroEngine({
      folder: dir,
      cacheDir: blockerFile,
      synthesize: async () => ({ samples: new Float32Array(2400), sampleRate: 24_000 }),
    });
    expect(await engine.health()).toBeNull();
    expect(engine.notices?.length).toBe(1);
    expect(engine.notices?.[0]).toContain('base lexicons only');
    const spoken = await engine.speak({ text: 'Hello world.', voice: 'af_heart' }, () => undefined, new AbortController().signal);
    expect(spoken.aborted).toBe(false);
    expect(spoken.samples).toBe(2400);
    engine.close(0);
  });

  it('Rule 23 invariant: lexicon words next to non-hash digits, glued symbols, or mixed case are never spelled; symbols are spoken aloud and hashes stay hashes', () => {
    const v = new Set([...INDEPENDENT_ENGLISH_VOCAB, 'bit', 'way', 'step', 'status', 'foo', 'home', 'github', 'typescript', 'openai']);
    const cases: Array<[string, string]> = [
      // Short hex hashes stay hashes (preserving leading zeros)
      ['add1234', 'a d d one two three four'],
      ['cafe0012', 'c a f e zero zero one two'],
      ['added12', 'a d d e d one two'],
      // Step 10: digits + short lexicon word (not a known unit)
      ['10bit', 'ten bit'],
      ['3way', 'three way'],
      ['4card', 'four card'],
      ['2step', 'two step'],
      // Step 12: meaningful glued symbols are spoken aloud (never dropped) and never spell lexicon words
      ['x=5', 'x equals five'],
      ['status=created', 'status equals created'],
      ['foo,created', 'foo, created'],
      ['$HOME', 'dollar home'],
      ['$created', 'dollar created'],
      ['created%', 'created percent'],
      ['a^b', 'a caret b'],
      ['a^created', 'a caret created'],
      ['created·done', 'created done'],
      // Step 13: mixed-case lexicon words
      ['GitHub', 'github'],
      ['TypeScript', 'typescript'],
      ['OpenAI', 'openai'],
      ['Created', 'created'],
    ];
    for (const [input, expected] of cases) {
      const r = normalizeForKokoro(input, v);
      expect(r.text, `input ${JSON.stringify(input)}`).toBe(expected);
      expect(r.spelledWords, `lexicon word spelled for ${JSON.stringify(input)}`).toEqual([]);
    }
  });

  it('records spelled fallback pieces only in memory during a call, clears on close(), and reports them through SpeechGuard and Mouth', async () => {
    const engine = new KokoroEngine({
      folder: 'C:\\fake\\kokoro',
      speaker: 'af_heart',
      vocab: INDEPENDENT_ENGLISH_VOCAB,
      synthesize: async () => ({ samples: new Float32Array(2400), sampleRate: 24_000 }),
    });
    const guarded = new SpeechGuard(engine);
    const reported: Array<{ words: string[]; piece: string }> = [];
    const mouth = new Mouth({
      engine: guarded,
      voice: 'af_heart',
      cues: false,
      out: {
        audio: () => undefined,
        delivery: () => undefined,
        error: () => undefined,
        spelled: (words, piece) => reported.push({ words, piece }),
      },
    });
    const reply = mouth.reply('r1');
    reply.text('Run flibbertigibbet test.');
    reply.end();
    await reply.done;
    expect(reported).toEqual([{ words: ['flibbertigibbet'], piece: 'Run flibbertigibbet test.' }]);
    expect(engine.spelledPieces).toEqual([{ text: 'Run flibbertigibbet test.', words: ['flibbertigibbet'] }]);
    // Closing the call clears the in-memory spelled diagnostics
    engine.close(0);
    expect(engine.spelledPieces).toEqual([]);
  });
});
