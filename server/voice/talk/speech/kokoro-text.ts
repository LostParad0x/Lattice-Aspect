import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KOKORO_TECH_LEXICON_ENTRIES, KOKORO_TECH_LEXICON_FILE, KOKORO_TECH_LEXICON_TEXT, KOKORO_TECH_WORDS, KOKORO_TOKENS } from './kokoro-tech-lexicon.js';

const yieldEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Option 1 zero-GPL text normalizer and guaranteed zero-OOV guard for Kokoro-82M (2026-11-27).
 *
 * Kokoro-82M in `sherpa-onnx` runs without `espeak-ng-data` (GPL-3.0) by looking up whitespace-separated words in its
 * Apache-2.0 English lexicons (`lexicon-us-en.txt`, `lexicon-gb-en.txt`) plus Lattice Aspect's own permissive
 * `lexicon-tech-en.txt`. `sherpa-onnx`'s `TokenizeFromLexiconStr` splits on whitespace and strips only trailing
 * `, . ! ? ; :`; any other attached punctuation, digit, dash, identifier, or unknown word is logged to stderr as
 * `OOV word skipped: '<word>'` and dropped silently from the audio.
 *
 * This module prevents any word from ever being skipped:
 *   1. Normalizes code-conversation text into natural spoken English (URLs, host:port, semver versions, ISO dates,
 *      file paths/extensions, units glued to numbers, percentages, math/arrows, em/en-dashes, camelCase/PascalCase,
 *      snake_case/kebab-case, hex hashes, and integers/decimals/ordinals).
 *   2. Removes all characters that `TokenizeFromLexiconStr` does not strip (`" ' ( ) [ ] { } ` * — –`) so punctuation
 *      never glues onto a word and causes a drop.
 *   3. Checks every remaining word against the loaded lexicon vocabulary (`vocab`). Any still-OOV word is expanded via
 *      contraction/possessive rules, compound-word splitting (both halves verified in `vocab`), or a deterministic
 *      letter-by-letter fallback (`a`..`z`, all 26 present in `lexicon-us-en.txt`).
 *
 * Result: every word token in the output is present in `vocab` (0 dropped words, verifiable deterministically by
 * `findKokoroOovWords` and empirically via `sherpa-onnx` stderr).
 */

const ONES = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
] as const;
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'] as const;
const SCALES = ['', 'thousand', 'million', 'billion', 'trillion'] as const;

const ORDINALS: Readonly<Record<string, string>> = Object.freeze({
  '1st': 'first', '2nd': 'second', '3rd': 'third', '4th': 'fourth', '5th': 'fifth',
  '6th': 'sixth', '7th': 'seventh', '8th': 'eighth', '9th': 'ninth', '10th': 'tenth',
  '11th': 'eleventh', '12th': 'twelfth', '13th': 'thirteenth', '14th': 'fourteenth',
  '15th': 'fifteenth', '16th': 'sixteenth', '17th': 'seventeenth', '18th': 'eighteenth',
  '19th': 'nineteenth', '20th': 'twentieth', '30th': 'thirtieth', '40th': 'fortieth',
  '50th': 'fiftieth', '60th': 'sixtieth', '70th': 'seventieth', '80th': 'eightieth',
  '90th': 'ninetieth', '100th': 'hundredth',
});

/** Exact trailing punctuation characters that sherpa-onnx `TokenizeFromLexiconStr` strips cleanly. */
const ALLOWED_TRAILING_PUNCT = /[,.:;!?]+$/;

/** Spoken expansion for common file extensions when attached to a file name. */
const FILE_EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  ts: 'dot t s',
  tsx: 'dot t s x',
  js: 'dot j s',
  jsx: 'dot j s x',
  mjs: 'dot m j s',
  cjs: 'dot c j s',
  json: 'dot json',
  jsonl: 'dot json l',
  md: 'dot m d',
  txt: 'dot text',
  css: 'dot c s s',
  scss: 'dot s c s s',
  html: 'dot h t m l',
  yml: 'dot yaml',
  yaml: 'dot yaml',
  toml: 'dot toml',
  xml: 'dot x m l',
  svg: 'dot s v g',
  png: 'dot p n g',
  jpg: 'dot jpeg',
  jpeg: 'dot jpeg',
  webp: 'dot webp',
  wav: 'dot wav',
  mp3: 'dot m p three',
  gguf: 'dot gguf',
  onnx: 'dot onnx',
  bin: 'dot bin',
  exe: 'dot e x e',
  dll: 'dot d l l',
  ps1: 'dot p s one',
  sh: 'dot s h',
  py: 'dot p y',
  rs: 'dot r s',
  go: 'dot go',
  cpp: 'dot c p p',
  hpp: 'dot h p p',
  h: 'dot h',
  c: 'dot c',
  sql: 'dot sql',
  db: 'dot d b',
  vscdb: 'dot v s c d b',
  zip: 'dot zip',
  tar: 'dot tar',
  bz2: 'dot b z two',
  gz: 'dot g z',
  log: 'dot log',
  key: 'dot key',
  env: 'dot env',
  lock: 'dot lock',
});

/** Units commonly attached directly to numbers (e.g. `32GB`, `445ms`, `5.2x`). */
const NUMBER_UNITS: Readonly<Record<string, string>> = Object.freeze({
  gb: 'gigabytes',
  gib: 'gibibytes',
  mb: 'megabytes',
  mib: 'mebibytes',
  kb: 'kilobytes',
  kib: 'kibibytes',
  tb: 'terabytes',
  tib: 'tebibytes',
  b: 'bytes',
  ms: 'milliseconds',
  us: 'microseconds',
  ns: 'nanoseconds',
  s: 'seconds',
  sec: 'seconds',
  min: 'minutes',
  mins: 'minutes',
  hr: 'hours',
  hrs: 'hours',
  hz: 'hertz',
  khz: 'kilohertz',
  mhz: 'megahertz',
  ghz: 'gigahertz',
  mbps: 'megabits per second',
  gbps: 'gigabits per second',
  kbps: 'kilobits per second',
  fps: 'frames per second',
  px: 'pixels',
  x: 'times',
  k: 'thousand',
  m: 'million',
});

/** Common contraction expansions used ONLY if the contraction itself is absent from `vocab`. */
const CONTRACTION_FALLBACK: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(.+)n't$/i, '$1 not'],
  [/^(.+)'re$/i, '$1 are'],
  [/^(.+)'ve$/i, '$1 have'],
  [/^(.+)'ll$/i, '$1 will'],
  [/^(.+)'d$/i, '$1 would'],
  [/^(.+)'m$/i, '$1 am'],
  [/^(.+)'s$/i, '$1 is'],
];

/** Converts an integer under 1000 into English words. */
function underThousand(n: number): string {
  const parts: string[] = [];
  const hundreds = Math.floor(n / 100);
  const rem = n % 100;
  if (hundreds > 0) parts.push(`${ONES[hundreds]} hundred`);
  if (rem >= 20) {
    const t = Math.floor(rem / 10);
    const o = rem % 10;
    parts.push(o ? `${TENS[t]} ${ONES[o]}` : TENS[t]!);
  } else if (rem > 0) {
    parts.push(ONES[rem]!);
  }
  return parts.join(' ');
}

/** Converts a non-negative integer into English words (or digit-by-digit if huge / leading-zero). */
export function integerToWords(raw: string): string {
  const clean = raw.replace(/,/g, '');
  if (!/^\d+$/.test(clean)) return raw;
  // Preserve leading-zero codes (e.g. "007" -> "zero zero seven") or very long digit strings
  if ((clean.length > 1 && clean.startsWith('0')) || clean.length > 12) {
    return [...clean].map((d) => ONES[Number(d)]!).join(' ');
  }
  const n = Number(clean);
  if (n === 0) return 'zero';
  if (!Number.isSafeInteger(n)) return [...clean].map((d) => ONES[Number(d)]!).join(' ');
  const groups: string[] = [];
  let left = n;
  let scale = 0;
  while (left > 0 && scale < SCALES.length) {
    const chunk = left % 1000;
    if (chunk > 0) {
      const words = underThousand(chunk);
      groups.unshift(SCALES[scale] ? `${words} ${SCALES[scale]}` : words);
    }
    left = Math.floor(left / 1000);
    scale += 1;
  }
  return groups.join(' ');
}

const DECADE_WORDS: Readonly<Record<number, string>> = Object.freeze({
  0: 'hundreds',
  10: 'tens',
  20: 'twenties',
  30: 'thirties',
  40: 'forties',
  50: 'fifties',
  60: 'sixties',
  70: 'seventies',
  80: 'eighties',
  90: 'nineties',
});

/** Spoken form of a 4-digit calendar year 1900..2099 (e.g. `2026` -> `twenty twenty six`, `1999` -> `nineteen ninety nine`). */
export function yearToWords(year: number): string {
  if (year === 1900) return 'nineteen hundred';
  if (year >= 1901 && year <= 1909) return `nineteen oh ${ONES[year - 1900]!}`;
  if (year >= 1910 && year <= 1999) return `nineteen ${underThousand(year - 1900)}`;
  if (year === 2000) return 'two thousand';
  if (year >= 2001 && year <= 2009) return `two thousand ${ONES[year - 2000]!}`;
  if (year >= 2010 && year <= 2099) return `twenty ${underThousand(year - 2000)}`;
  return integerToWords(String(year));
}

/** Spoken form of a 4-digit decade (`1990s` -> `nineteen nineties`, `2000s` -> `two thousands`, `2020s` -> `twenty twenties`). */
function fourDigitDecadeToWords(baseYear: number): string {
  const century = Math.floor(baseYear / 100);
  const rem = baseYear % 100;
  const dec = DECADE_WORDS[rem];
  if (!dec) return integerToWords(String(baseYear));
  if (baseYear === 2000) return 'two thousands';
  if (century === 19) return `nineteen ${dec}`;
  if (century === 20) return `twenty ${dec}`;
  return `${integerToWords(String(century))} ${dec}`;
}

/** Converts an integer or decimal string (e.g. `0.87`, `482`, `349,886,476`) into English words. */
export function numberToWords(raw: string): string {
  const trimmed = raw.trim();
  const neg = trimmed.startsWith('-');
  const unsigned = neg ? trimmed.slice(1) : trimmed;
  const dot = unsigned.indexOf('.');
  let spoken: string;
  if (dot >= 0) {
    const whole = unsigned.slice(0, dot) || '0';
    const frac = unsigned.slice(dot + 1);
    const fracWords = [...frac].map((d) => ONES[Number(d)] ?? d).join(' ');
    spoken = `${integerToWords(whole)} point ${fracWords}`;
  } else {
    spoken = integerToWords(unsigned);
  }
  return neg ? `minus ${spoken}` : spoken;
}

/** Spells a short token character-by-character (letters a..z and digits 0..9). */
function spellCharacters(token: string): string {
  const out: string[] = [];
  for (const ch of token.toLowerCase()) {
    if (ch >= 'a' && ch <= 'z') out.push(ch);
    else if (ch >= '0' && ch <= '9') out.push(ONES[Number(ch)]!);
  }
  return out.join(' ');
}

/** Splits camelCase / PascalCase / acronym-joined identifiers (`AudioCppHost` -> `Audio Cpp Host`, `getHTTPUrl` -> `get HTTP Url`). */
function splitCamelCase(token: string): string {
  return token
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2');
}

/** Spoken form of an IPv4 address + optional port (`127.0.0.1:4871` -> `one twenty seven dot zero dot zero dot one port four eight seven one`). */
function speakHostPort(host: string, port?: string): string {
  const h = /^\d+(?:\.\d+){3}$/.test(host)
    ? host.split('.').map((p) => integerToWords(p)).join(' dot ')
    : host.replace(/\./g, ' dot ');
  return port ? `${h} port ${integerToWords(port)}` : h;
}

/** Spoken form of a semantic version (`v0.11.0` -> `version zero point eleven point zero`). */
function speakVersion(hasV: boolean, nums: string): string {
  const parts = nums.split('.').map((n) => integerToWords(n)).join(' point ');
  return hasV ? `version ${parts}` : parts;
}

/** Spoken form of a path or dotted filename (`server/voice/setup.ts` -> `server slash voice slash setup dot t s`). */
function speakPathOrFile(raw: string): string {
  // Handle Windows drive prefix like C:\Temp\foo or F:\Local
  let text = raw.replace(/^([A-Za-z]):[\\/]+/, (_m, drive: string) => `${drive.toLowerCase()} drive slash `);
  // Handle compound extensions first (.voice.gguf, .tar.bz2, .d.ts)
  text = text
    .replace(/\.tar\.bz2\b/gi, ' dot tar dot b z two')
    .replace(/\.tar\.gz\b/gi, ' dot tar dot g z')
    .replace(/\.voice\.gguf\b/gi, ' dot voice dot gguf')
    .replace(/\.d\.ts\b/gi, ' dot d dot t s');
  // Replace slashes with spoken slash when separating path segments
  text = text.replace(/[\\/]+/g, ' slash ');
  // Replace known extensions on file names
  text = text.replace(/\.([A-Za-z][A-Za-z0-9]{0,5})\b/g, (_m, ext: string) => {
    const low = ext.toLowerCase();
    return FILE_EXTENSIONS[low] ? ` ${FILE_EXTENSIONS[low]}` : ` dot ${ext}`;
  });
  return text;
}

const vocabCache = new Map<string, Set<string>>();

/** Maximum chunk length normalized per pass (Q1: arbitrarily long inputs are split into chunks, never silently truncated). */
export const KOKORO_NORMALIZE_CHUNK_CHARS = 2_000;
/** Legacy alias kept for compatibility. */
export const MAX_KOKORO_INPUT_CHARS = KOKORO_NORMALIZE_CHUNK_CHARS;
/** Target max length of each synthesis segment sent to sherpa-onnx so barge-in stops promptly between segments. */
export const KOKORO_SYNTH_CHUNK_CHARS = 280;

/**
 * Splits normalized Kokoro text into short speakable segments (`<= maxChars`) at sentence endings first, then clauses,
 * then whitespace. Guarantees every word is kept while allowing prompt barge-in cancellation between segments.
 */
export function splitKokoroSynthSegments(text: string, maxChars = KOKORO_SYNTH_CHUNK_CHARS): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const segments: string[] = [];
  let start = 0;
  while (start < clean.length) {
    while (start < clean.length && clean[start] === ' ') start += 1;
    if (start >= clean.length) break;
    if (clean.length - start <= maxChars) {
      segments.push(clean.slice(start).trim());
      break;
    }
    const window = clean.slice(start, start + maxChars + 1);
    let cut = -1;
    // 1. Prefer sentence boundary (. ! ? ;) followed by space
    for (let i = window.length - 2; i >= Math.floor(maxChars * 0.35); i--) {
      if (/[.!?;]/.test(window[i]!) && window[i + 1] === ' ') { cut = i + 1; break; }
    }
    // 2. Otherwise prefer clause boundary (, :) followed by space
    if (cut < 0) {
      for (let i = window.length - 2; i >= Math.floor(maxChars * 0.4); i--) {
        if (/[,:]/.test(window[i]!) && window[i + 1] === ' ') { cut = i + 1; break; }
      }
    }
    // 3. Otherwise break at last space
    if (cut < 0) {
      const sp = window.lastIndexOf(' ');
      cut = sp > 0 ? sp : maxChars;
    }
    const part = clean.slice(start, start + cut).trim();
    if (part) segments.push(part);
    start += cut;
  }
  return segments;
}

/** Splits arbitrarily long raw input into linear-time normalization chunks without ever dropping text. */
function splitRawChunks(input: string, maxChars = KOKORO_NORMALIZE_CHUNK_CHARS): string[] {
  if (input.length <= maxChars) return [input];
  const chunks: string[] = [];
  let start = 0;
  const minBreak = Math.floor(maxChars * 0.5);
  while (start < input.length) {
    if (input.length - start <= maxChars) {
      chunks.push(input.slice(start));
      break;
    }
    const slice = input.slice(start, start + maxChars + 1);
    let cut = slice.lastIndexOf('\n');
    if (cut < minBreak) {
      cut = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('\t'));
    }
    if (cut < minBreak) cut = maxChars;
    else cut += 1; // keep delimiter attached cleanly to chunk boundary
    chunks.push(input.slice(start, start + cut));
    start += cut;
  }
  return chunks;
}

/** Bump whenever morphological derivation rules, CMUdict delta, or cache format change so stale caches are never reused (R2). */
export const KOKORO_LEXICON_RULE_VERSION = 'v2';

/** Voiceless consonants for regular English -s/-ed allomorphs (includes s, ʃ, ʧ so fixed/pushed/cached/indexed end in /t/, R1). */
const VOICELESS_CONSONANTS = new Set(['p', 't', 'k', 'f', 'θ', 's', 'ʃ', 'ʧ']);
const SIBILANT_CONSONANTS = new Set(['s', 'z', 'ʃ', 'ʒ', 'ʧ', 'ʤ']);
const ALVEOLAR_STOPS = new Set(['t', 'd']);
const VALID_KOKORO_TOKEN_SET = new Set<string>(KOKORO_TOKENS);
const SHORT_CVC_STEM = /(?:^|[^aeiou])[aeiou][bcdfghjklmnpqrstvz]$/;
const CLOSED_FUNCTION_WORDS = new Set(['the', 'and', 'for', 'not', 'but', 'all', 'any', 'our', 'her', 'his', 'its', 'who', 'why', 'how', 'too', 'yet', 'per', 'via', 'now', 'own', 'few', 'off', 'out']);

/**
 * Curated list of known stem pairs whose inflections collide in spelling (R1): short non-`-e` stems vs `-e` partners,
 * and `-ie` stems vs unrelated short words (`pie`/`ping`, `die`/`ding`, `tie`/`ting`). A derived form NEVER replaces a
 * dictionary entry and NEVER emits any ambiguous spelling from this list.
 */
export const KNOWN_AMBIGUOUS_INFLECTION_PAIRS: ReadonlyArray<readonly [string, string, readonly string[]]> = Object.freeze([
  ['tap', 'tape', ['taped', 'taping']],
  ['rat', 'rate', ['rated', 'rating']],
  ['car', 'care', ['cared', 'caring']],
  ['cod', 'code', ['coded', 'coding']],
  ['hop', 'hope', ['hoped', 'hoping']],
  ['pie', 'ping', ['ping']],
  ['die', 'ding', ['ding']],
  ['tie', 'ting', ['ting']],
  ['lie', 'ling', ['ling']],
  ['pin', 'pine', ['pined', 'pining']],
  ['plan', 'plane', ['planed', 'planing']],
  ['star', 'stare', ['stared', 'staring']],
  ['bar', 'bare', ['bared', 'baring']],
  ['scar', 'scare', ['scared', 'scaring']],
  ['rob', 'robe', ['robed', 'robing']],
  ['mop', 'mope', ['moped', 'moping']],
  ['rip', 'ripe', ['riped', 'riping']],
  ['strip', 'stripe', ['striped', 'striping']],
  ['scrap', 'scrape', ['scraped', 'scraping']],
  ['bit', 'bite', ['bited', 'biting']],
  ['hid', 'hide', ['hided', 'hiding']],
  ['rid', 'ride', ['rided', 'riding']],
  ['slid', 'slide', ['slided', 'sliding']],
  ['din', 'dine', ['dined', 'dining']],
  ['shin', 'shine', ['shined', 'shining']],
  ['spit', 'spite', ['spited', 'spiting']],
  ['fad', 'fade', ['faded', 'fading']],
  ['wad', 'wade', ['waded', 'wading']],
  ['wag', 'wage', ['waged', 'waging']],
  ['gap', 'gape', ['gaped', 'gaping']],
  ['hat', 'hate', ['hated', 'hating']],
  ['mat', 'mate', ['mated', 'mating']],
  ['not', 'note', ['noted', 'noting']],
  ['cut', 'cute', ['cuted', 'cuting']],
  ['win', 'wine', ['wined', 'wining']],
]);

const AMBIGUOUS_DERIVED_BLOCKLIST: ReadonlySet<string> = new Set(
  KNOWN_AMBIGUOUS_INFLECTION_PAIRS.flatMap(([, , forms]) => forms),
);

export interface KokoroLexiconFileResult {
  path: string | null;
  degradedReason?: string;
}

export interface KokoroLexiconCacheOptions {
  /** Override cache directory (tests: unwritable or file-blocked directory without touching host %TEMP%). */
  cacheDir?: string;
  /** Override bundled CMUdict Brotli file path (tests). */
  cmudictPath?: string | null;
}

const inflectionFileCache = new Map<string, string>();
let bundledCmudictInfoCache: { path: string; stamp: string } | null | undefined;

/** Resolves Lattice Aspect's bundled BSD-2-Clause CMUdict delta (`kokoro-cmudict-en.txt`, plain UTF-8) in dev or built dist/. */
export function resolveBundledCmudictPath(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'kokoro-cmudict-en.txt'),
    path.resolve(here, '../../../../../../server/voice/talk/speech/kokoro-cmudict-en.txt'),
  ];
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* try next */ }
  }
  return null;
}

function bundledCmudictInfo(override?: string | null): { path: string; stamp: string } | null {
  if (override === null) return null;
  if (override) {
    const stamp = statStamp(override);
    return stamp === 'none' ? null : { path: override, stamp };
  }
  if (bundledCmudictInfoCache !== undefined) return bundledCmudictInfoCache;
  const p = resolveBundledCmudictPath();
  if (!p) { bundledCmudictInfoCache = null; return null; }
  const stamp = statStamp(p);
  bundledCmudictInfoCache = stamp === 'none' ? null : { path: p, stamp };
  return bundledCmudictInfoCache;
}

function defaultKokoroCacheDir(override?: string): string {
  return override ? path.resolve(override) : path.join(os.tmpdir(), 'lattice-aspect-kokoro');
}

function ensureSafeCacheDir(cacheDir: string): { ok: true } | { ok: false; reason: string } {
  try {
    try {
      const pre = fs.lstatSync(cacheDir);
      if (pre.isSymbolicLink() || !pre.isDirectory()) return { ok: false, reason: `${cacheDir} is not a plain directory` };
      return { ok: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, reason: (error as Error).message };
    }
    fs.mkdirSync(cacheDir, { recursive: true });
    const st = fs.lstatSync(cacheDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false, reason: `${cacheDir} is not a plain directory` };
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
}

function writeAtomicCacheFile(cacheDir: string, target: string, content: Buffer | string): { ok: true } | { ok: false; reason: string } {
  const tmp = path.join(cacheDir, `.${path.basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx' });
    fs.renameSync(tmp, target);
    return { ok: true };
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* gone */ }
    try {
      const st = fs.lstatSync(target);
      if (st.isFile() && !st.isSymbolicLink()) return { ok: true };
    } catch { /* missing */ }
    return { ok: false, reason: (error as Error).message };
  }
}

/**
 * Returns Lattice Aspect's bundled BSD-2-Clause CMUdict delta (`kokoro-cmudict-en.txt`, 71,874 real US English words
 * missing from Kokoro's base US/GB lexicons, including `created`, `opened`, `explained`, `mentioned`, `copied`, `denied`,
 * `queried`). Read directly in place with zero decompression and zero temp writes (R1/R3).
 */
export function ensureKokoroCmudictLexiconFile(opts: KokoroLexiconCacheOptions = {}): KokoroLexiconFileResult {
  const info = bundledCmudictInfo(opts.cmudictPath);
  return info ? { path: info.path } : { path: null };
}

/** Async wrapper matching `ensureKokoroCmudictLexiconFile` (no temp writes or decompression required). */
export async function ensureKokoroCmudictLexiconFileAsync(opts: KokoroLexiconCacheOptions = {}): Promise<KokoroLexiconFileResult> {
  return ensureKokoroCmudictLexiconFile(opts);
}

/**
 * Pure last-resort regular English inflection derivation (R1):
 * - A derived form NEVER replaces any form a dictionary supplies (`existing`).
 * - Voiceless consonants include `s, ʃ, ʧ` so `-ed` after `/s/`, `/ʃ/`, `/ʧ/` (`fixed`, `pushed`, `cached`, `indexed`) gets `/t/`.
 * - `-ie` stems form `-ying` (`dying`, `tying`, `lying`), NEVER dropping `e` to form `ping`/`ding`/`ting`.
 * - Short CVC non-`-e` stems and stems with an `-e` partner in `existing` (`tap`/`tape`, `rat`/`rate`, `car`/`care`, `cod`/`code`, `hop`/`hope`)
 *   NEVER derive bare `-ed` / `-ing`.
 * - Any target spelling in `KNOWN_AMBIGUOUS_INFLECTION_PAIRS` or produced by two conflicting stems is dropped.
 */
export function deriveSafeInflections(stems: ReadonlyMap<string, string>, existing: ReadonlySet<string>): string[] {
  const candidates = new Map<string, string | null>();
  const propose = (word: string, ipa: string) => {
    if (existing.has(word) || AMBIGUOUS_DERIVED_BLOCKLIST.has(word)) return;
    if (!candidates.has(word)) candidates.set(word, ipa);
    else if (candidates.get(word) !== ipa) candidates.set(word, null);
  };

  for (const [w, ipa] of stems) {
    if (!/^[a-z]{3,14}$/.test(w) || CLOSED_FUNCTION_WORDS.has(w)) continue;
    if (/(?:ed|ing|ies|ied)$/.test(w) || (w.endsWith('s') && !/(?:ss|us|is)$/.test(w))) continue;
    const toks = ipa.split(/\s+/).filter(Boolean);
    if (!toks.length || toks.some((t) => !VALID_KOKORO_TOKEN_SET.has(t))) continue;
    const last = toks[toks.length - 1]!;
    // Regular -s / -es / -ies
    const sSuffix = SIBILANT_CONSONANTS.has(last) ? 'ɪ z' : VOICELESS_CONSONANTS.has(last) ? 's' : 'z';
    if (w.endsWith('y') && !/[aeiou]y$/.test(w)) propose(`${w.slice(0, -1)}ies`, `${ipa} z`);
    else if (/(?:s|sh|ch|x|z)$/.test(w)) propose(`${w}es`, `${ipa} ɪ z`);
    else propose(`${w}s`, `${ipa} ${sSuffix}`);

    // Regular -ed / -d / -ied and -ing (with strict CVC, -ie, and -e-partner collision guards)
    const edSuffix = ALVEOLAR_STOPS.has(last) ? 'ɪ d' : VOICELESS_CONSONANTS.has(last) ? 't' : 'd';
    const hasEPartner = !w.endsWith('e') && (existing.has(`${w}e`) || stems.has(`${w}e`));
    const isShortCvc = !w.endsWith('e') && SHORT_CVC_STEM.test(w);
    if (w.endsWith('ie')) {
      propose(`${w}d`, `${ipa} d`);
      if (w.length >= 3 && w !== 'pie') propose(`${w.slice(0, -2)}ying`, `${ipa} ɪ ŋ`);
    } else if (w.endsWith('e') && !w.endsWith('ee')) {
      propose(`${w}d`, `${ipa} ${edSuffix}`);
      if (!/(?:ye|oe)$/.test(w)) propose(`${w.slice(0, -1)}ing`, `${ipa} ɪ ŋ`);
    } else if (w.endsWith('y') && !/[aeiou]y$/.test(w)) {
      propose(`${w.slice(0, -1)}ied`, `${ipa} d`);
      propose(`${w}ing`, `${ipa} ɪ ŋ`);
    } else if (!hasEPartner && !isShortCvc) {
      propose(`${w}ed`, `${ipa} ${edSuffix}`);
      propose(`${w}ing`, `${ipa} ɪ ŋ`);
    }
  }

  const lines: string[] = [];
  for (const [word, ipa] of candidates) {
    if (ipa !== null) lines.push(`${word} ${ipa}`);
  }
  lines.sort();
  return lines;
}

function statStamp(file: string): string {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? `${st.size}:${Math.round(st.mtimeMs)}` : 'none';
  } catch {
    return 'none';
  }
}

const TECH_LEXICON_HASH = createHash('sha256').update(KOKORO_TECH_LEXICON_TEXT).digest('hex').slice(0, 12);

function lexiconFingerprint(folder: string, opts: KokoroLexiconCacheOptions): { key: string; usFile: string; gbFile: string; folderTechFile: string } | null {
  const usFile = path.join(folder, 'lexicon-us-en.txt');
  const usStamp = statStamp(usFile);
  if (usStamp === 'none') return null;
  const gbFile = path.join(folder, 'lexicon-gb-en.txt');
  const folderTechFile = path.join(folder, KOKORO_TECH_LEXICON_FILE);
  const cmuInfo = bundledCmudictInfo(opts.cmudictPath);
  const cacheDir = defaultKokoroCacheDir(opts.cacheDir);
  const key = [
    KOKORO_LEXICON_RULE_VERSION,
    path.resolve(folder).toLowerCase(),
    cacheDir.toLowerCase(),
    TECH_LEXICON_HASH,
    `cmu=${cmuInfo?.stamp ?? 'none'}`,
    `us=${usStamp}`,
    `gb=${statStamp(gbFile)}`,
    `ftech=${statStamp(folderTechFile)}`,
  ].join('|');
  return { key, usFile, gbFile, folderTechFile };
}

/**
 * Last-resort derived inflection lexicon file (R1/R2/R3):
 * - Runs ONLY for tech/coding stems (and small custom lexicons without CMUdict) whose inflected spelling is absent from
 *   Tech + US + GB + CMUdict, so everyday English words always use human-curated dictionary pronunciations and startup stays fast.
 * - Keyed on `KOKORO_LEXICON_RULE_VERSION`, tech lexicon hash, CMUdict hash, US/GB/folder-tech timestamps (R2).
 * - Never throws on an unwritable or blocked temp folder; returns `{ path: null, degradedReason }` (R3).
 */
export function ensureKokoroInflectionLexiconFileResult(folder: string, opts: KokoroLexiconCacheOptions = {}): KokoroLexiconFileResult {
  const fp = lexiconFingerprint(folder, opts);
  if (!fp) return { path: null };
  const cached = inflectionFileCache.get(fp.key);
  if (cached) {
    try {
      const st = fs.lstatSync(cached);
      if (st.isFile() && !st.isSymbolicLink()) return { path: cached };
    } catch { /* rebuild */ }
  }

  const cacheDir = defaultKokoroCacheDir(opts.cacheDir);
  const dirOk = ensureSafeCacheDir(cacheDir);
  if (!dirOk.ok) return { path: null, degradedReason: `derived lexicon cache unavailable (${dirOk.reason})` };

  const tag = createHash('sha256').update(fp.key).digest('hex').slice(0, 12);
  const target = path.join(cacheDir, `lexicon-inflections-${KOKORO_LEXICON_RULE_VERSION}-${tag}.txt`);
  try {
    const st = fs.lstatSync(target);
    if (st.isFile() && !st.isSymbolicLink()) {
      inflectionFileCache.set(fp.key, target);
      return { path: target };
    }
    if (st.isSymbolicLink()) return { path: null, degradedReason: 'derived lexicon cache file is a symbolic link' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { path: null, degradedReason: (error as Error).message };
  }

  try {
    const usEntries = new Map<string, string>();
    for (const line of fs.readFileSync(fp.usFile, 'utf8').split(/\r?\n/)) {
      const sp = line.indexOf(' ');
      if (sp > 0) {
        const w = line.slice(0, sp).toLowerCase();
        if (!usEntries.has(w)) usEntries.set(w, line.slice(sp + 1).trim());
      }
    }
    const existing = new Set<string>([...KOKORO_TECH_WORDS, ...usEntries.keys()]);
    if (fs.existsSync(fp.gbFile)) {
      for (const line of fs.readFileSync(fp.gbFile, 'utf8').split(/\r?\n/)) {
        const sp = line.indexOf(' ');
        if (sp > 0) existing.add(line.slice(0, sp).toLowerCase());
      }
    }
    if (fs.existsSync(fp.folderTechFile)) {
      for (const line of fs.readFileSync(fp.folderTechFile, 'utf8').split(/\r?\n/)) {
        const sp = line.indexOf(' ');
        if (sp > 0) existing.add(line.slice(0, sp).toLowerCase());
      }
    }
    const cmuRes = ensureKokoroCmudictLexiconFile(opts);
    if (cmuRes.path && fs.existsSync(cmuRes.path)) {
      for (const line of fs.readFileSync(cmuRes.path, 'utf8').split(/\r?\n/)) {
        const sp = line.indexOf(' ');
        if (sp > 0) existing.add(line.slice(0, sp).toLowerCase());
      }
    }

    // Derive last-resort inflections from Lattice Aspect's tech stems (plus small custom lexicons without CMUdict)
    const stems = new Map<string, string>();
    for (const [w, phones] of KOKORO_TECH_LEXICON_ENTRIES) {
      const low = w.toLowerCase();
      if (!stems.has(low)) stems.set(low, phones);
    }
    if (!cmuRes.path && usEntries.size <= 5_000) {
      for (const [w, phones] of usEntries) {
        if (!stems.has(w)) stems.set(w, phones);
      }
    }
    const lines = deriveSafeInflections(stems, existing);
    const wrote = writeAtomicCacheFile(cacheDir, target, lines.length ? `${lines.join('\n')}\n` : '');
    if (!wrote.ok) return { path: null, degradedReason: `could not write derived lexicon cache (${wrote.reason})` };
    inflectionFileCache.set(fp.key, target);
    return { path: target };
  } catch (error) {
    return { path: null, degradedReason: `could not build derived lexicon (${(error as Error).message})` };
  }
}

/** Backwards-compatible wrapper returning the derived lexicon path or null (never throws on unwritable temp dir, R3). */
export function ensureKokoroInflectionLexiconFile(folder: string, opts: KokoroLexiconCacheOptions = {}): string | null {
  return ensureKokoroInflectionLexiconFileResult(folder, opts).path;
}

export interface PreparedKokoroLexicons {
  /** Exact lexicon file paths ready to pass to `sherpa-onnx` (comma-joined). */
  files: string[];
  /** Complete lowercase vocabulary matching the exact `files` loaded by `sherpa-onnx`. */
  vocab: Set<string>;
  /** Non-empty when a supplemental temp cache could not be written and Kokoro fell back to base lexicons (R3). */
  degradedReasons: string[];
}

function parseLexiconTextInto(text: string, vocab: Set<string>): void {
  let start = 0;
  const len = text.length;
  while (start < len) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = len;
    const sp = text.indexOf(' ', start);
    if (sp > start && sp < end) {
      vocab.add(text.slice(start, sp).toLowerCase());
    }
    start = end + 1;
  }
}

/**
 * Loads the complete lowercase vocabulary matching the exact lexicon files `sherpa-onnx` loads
 * (`lexicon-tech-en.txt`, `lexicon-us-en.txt`, `lexicon-gb-en.txt`, bundled CMUdict delta, and guarded derived fallback).
 * Throws ONLY if `lexicon-us-en.txt` itself is absent; an unwritable temp folder degrades gracefully (R3).
 */
export function prepareKokoroLexicons(folder: string, opts: KokoroLexiconCacheOptions & { techFile?: string | null; techDegradedReason?: string } = {}): PreparedKokoroLexicons {
  const fp = lexiconFingerprint(folder, opts);
  if (!fp) throw new Error(`Kokoro lexicon not found: ${path.join(folder, 'lexicon-us-en.txt')}`);
  const degradedReasons: string[] = [];
  if (opts.techDegradedReason) degradedReasons.push(opts.techDegradedReason);
  const cmu = ensureKokoroCmudictLexiconFile(opts);
  if (cmu.degradedReason) degradedReasons.push(cmu.degradedReason);
  const inf = ensureKokoroInflectionLexiconFileResult(folder, opts);
  if (inf.degradedReason) degradedReasons.push(inf.degradedReason);

  const files: string[] = [];
  if (opts.techFile && fs.existsSync(opts.techFile)) files.push(opts.techFile);
  else if (opts.techFile === undefined && fs.existsSync(fp.folderTechFile)) files.push(fp.folderTechFile);
  files.push(fp.usFile);
  if (fs.existsSync(fp.gbFile)) files.push(fp.gbFile);
  if (cmu.path && fs.existsSync(cmu.path)) files.push(cmu.path);
  if (inf.path && fs.existsSync(inf.path)) files.push(inf.path);

  const cacheKey = `${fp.key}|files=${files.join(',')}`;
  const cached = vocabCache.get(cacheKey);
  if (cached) return { files, vocab: cached, degradedReasons };

  const vocab = new Set<string>();
  // Include KOKORO_TECH_WORDS only when a tech lexicon file is actually loaded (or default loadKokoroVocab call)
  if (opts.techFile !== null) {
    for (const w of KOKORO_TECH_WORDS) vocab.add(w);
  }
  for (const file of files) {
    try {
      parseLexiconTextInto(fs.readFileSync(file, 'utf8'), vocab);
    } catch (error) {
      if (file === fp.usFile) throw error;
      degradedReasons.push(`could not read ${path.basename(file)} (${(error as Error).message})`);
    }
  }
  vocabCache.set(cacheKey, vocab);
  return { files, vocab, degradedReasons };
}

/** Async non-blocking variant of `prepareKokoroLexicons` (decompresses CMUdict on libuv threadpool and yields between files). */
export async function prepareKokoroLexiconsAsync(folder: string, opts: KokoroLexiconCacheOptions & { techFile?: string | null; techDegradedReason?: string } = {}): Promise<PreparedKokoroLexicons> {
  const fp = lexiconFingerprint(folder, opts);
  if (!fp) throw new Error(`Kokoro lexicon not found: ${path.join(folder, 'lexicon-us-en.txt')}`);
  const degradedReasons: string[] = [];
  if (opts.techDegradedReason) degradedReasons.push(opts.techDegradedReason);
  const cmu = await ensureKokoroCmudictLexiconFileAsync(opts);
  if (cmu.degradedReason) degradedReasons.push(cmu.degradedReason);
  const inf = ensureKokoroInflectionLexiconFileResult(folder, opts);
  if (inf.degradedReason) degradedReasons.push(inf.degradedReason);

  const files: string[] = [];
  if (opts.techFile && fs.existsSync(opts.techFile)) files.push(opts.techFile);
  else if (opts.techFile === undefined && fs.existsSync(fp.folderTechFile)) files.push(fp.folderTechFile);
  files.push(fp.usFile);
  if (fs.existsSync(fp.gbFile)) files.push(fp.gbFile);
  if (cmu.path && fs.existsSync(cmu.path)) files.push(cmu.path);
  if (inf.path && fs.existsSync(inf.path)) files.push(inf.path);

  const cacheKey = `${fp.key}|files=${files.join(',')}`;
  const cached = vocabCache.get(cacheKey);
  if (cached) return { files, vocab: cached, degradedReasons };

  const vocab = new Set<string>();
  if (opts.techFile !== null) {
    for (const w of KOKORO_TECH_WORDS) vocab.add(w);
  }
  for (const file of files) {
    try {
      const content = await fs.promises.readFile(file, 'utf8');
      parseLexiconTextInto(content, vocab);
      await yieldEventLoop();
    } catch (error) {
      if (file === fp.usFile) throw error;
      degradedReasons.push(`could not read ${path.basename(file)} (${(error as Error).message})`);
    }
  }
  vocabCache.set(cacheKey, vocab);
  return { files, vocab, degradedReasons };
}

export function loadKokoroVocab(folder: string, opts: KokoroLexiconCacheOptions = {}): Set<string> {
  return prepareKokoroLexicons(folder, opts).vocab;
}

/** Clears all cached vocab and lexicon file maps (tests). */
export function clearKokoroVocabCache(): void {
  vocabCache.clear();
  inflectionFileCache.clear();
  bundledCmudictInfoCache = undefined;
}

/**
 * Attempts to split an unknown word into two or three known lexicon words (greedy longest prefix match, min 2 chars per
 * piece), so compounds like `backpressure` -> `back pressure` or `typecheck` -> `type check` stay natural words rather
 * than spelling out letter by letter.
 */
function splitCompound(word: string, vocab: ReadonlySet<string>): string[] | null {
  if (word.length < 6) return null;
  // Require at least 3 chars per half so ordinary words never split into awkward 2-letter fragments ("to kens", "ag ents")
  for (let i = word.length - 3; i >= 3; i--) {
    const left = word.slice(0, i);
    const right = word.slice(i);
    if (vocab.has(left) && vocab.has(right)) return [left, right];
  }
  return null;
}

/** Resolves a single clean word (no outer punctuation) against `vocab` so it NEVER becomes OOV. Records any word
 * that fell through to letter-by-letter spelling in `spelledOut` (for in-memory call activity diagnostics, V10). */
function resolveWord(rawWord: string, vocab: ReadonlySet<string>, spelledOut?: string[]): string {
  // Strip any stray leading/trailing apostrophes
  const trimmed = rawWord.replace(/^'+|'+$/g, '');
  if (!trimmed) return '';
  const low = trimmed.toLowerCase();
  if (vocab.has(low)) return low;

  // Try contraction/possessive expansion (e.g. `server's` -> `server is` or `server` + `s` if absent)
  if (low.includes("'")) {
    for (const [pattern, replacement] of CONTRACTION_FALLBACK) {
      if (pattern.test(low)) {
        const expanded = low.replace(pattern, replacement).split(/\s+/).filter(Boolean);
        if (expanded.every((w) => vocab.has(w))) return expanded.join(' ');
        // Even if the stem itself needs resolving, recurse on parts
        return expanded.map((w) => resolveWord(w, vocab, spelledOut)).filter(Boolean).join(' ');
      }
    }
    const stripped = low.replace(/'/g, '');
    if (vocab.has(stripped)) return stripped;
  }

  // Try stripping diacritics (e.g. café -> cafe)
  const ascii = low.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (ascii !== low && vocab.has(ascii)) return ascii;

  // Try splitting digits/camelCase if anything slipped through
  const splitParts = splitCamelCase(trimmed).split(/\s+/).filter(Boolean);
  if (splitParts.length > 1) {
    return splitParts.map((p) => {
      if (/^\d+$/.test(p)) return integerToWords(p);
      return resolveWord(p, vocab, spelledOut);
    }).filter(Boolean).join(' ');
  }

  // Pure numeric token
  if (/^\d+$/.test(ascii)) return integerToWords(ascii);

  // Short all-caps acronym (2..5 letters) not in tech lexicon -> spell letters clearly (e.g. "ZFS" -> "z f s")
  if (/^[A-Z]{2,5}$/.test(trimmed)) {
    spelledOut?.push(trimmed);
    return spellCharacters(trimmed);
  }

  // Try compound word split (e.g. `worktree` -> `work tree` when absent)
  const compound = splitCompound(ascii, vocab);
  if (compound) return compound.join(' ');

  // Never silently drop an unknown word: spell letter by letter (every a..z is in vocab) and report it for call diagnostics
  if (ascii.length >= 2) spelledOut?.push(trimmed);
  return spellCharacters(ascii);
}

export interface KokoroNormalizedResult {
  /** Final text ready for `sherpa-onnx` Kokoro synthesis. */
  text: string;
  /** Number of tokens rewritten by the zero-drop vocabulary fallback pass. */
  fallbackRewrites: number;
  /** Words that fell back to letter-by-letter spelling (deduplicated, in order, for in-memory call activity, V10). */
  spelledWords: string[];
}

/**
 * Normalizes arbitrary conversational and coding text for Kokoro-82M without espeak-ng (see `docs/voice/KOKORO-SPEECH-RULES.md`).
 * Long inputs are split into linear-time chunks and NEVER silently truncated (Q1).
 * When `vocab` is provided, guarantees that EVERY token in `result.text` exists in `vocab` (zero skipped words).
 */
export function normalizeForKokoro(input: string, vocab?: ReadonlySet<string>): KokoroNormalizedResult {
  const full = String(input ?? '');
  if (!full.trim()) return { text: '', fallbackRewrites: 0, spelledWords: [] };
  const chunks = splitRawChunks(full, KOKORO_NORMALIZE_CHUNK_CHARS);
  if (chunks.length > 1) {
    const parts: string[] = [];
    let totalRewrites = 0;
    const spelled: string[] = [];
    for (const chunk of chunks) {
      const r = normalizeChunkForKokoro(chunk, vocab);
      if (r.text) parts.push(r.text);
      totalRewrites += r.fallbackRewrites;
      for (const w of r.spelledWords) if (!spelled.includes(w)) spelled.push(w);
    }
    return { text: parts.join(' '), fallbackRewrites: totalRewrites, spelledWords: spelled };
  }
  return normalizeChunkForKokoro(chunks[0]!, vocab);
}

function normalizeChunkForKokoro(rawChunk: string, vocab?: ReadonlySet<string>): KokoroNormalizedResult {
  let s = rawChunk;
  if (!s.trim()) return { text: '', fallbackRewrites: 0, spelledWords: [] };

  // 1. Transliterate special Latin letters that NFD does not decompose (ß -> ss, Ł -> l, ø -> o, æ -> ae, œ -> oe),
  // strip Latin combining marks, and replace non-Latin script runs with a spoken placeholder so they never vanish silently.
  s = s
    .replace(/\u00DF/g, 'ss')
    .replace(/\u1E9E/g, 'SS')
    .replace(/\u0141/g, 'L')
    .replace(/\u0142/g, 'l')
    .replace(/\u00D8/g, 'O')
    .replace(/\u00F8/g, 'o')
    .replace(/\u00C6/g, 'AE')
    .replace(/\u00E6/g, 'ae')
    .replace(/\u0152/g, 'OE')
    .replace(/\u0153/g, 'oe')
    .replace(/\u0110/g, 'D')
    .replace(/\u0111/g, 'd')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    // Replace runs of non-Latin letters (Cyrillic, CJK, Arabic, Greek, etc.) with a spoken placeholder instead of silence
    .replace(/(?:[^\p{ASCII}\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u2032\u00AB\u00BB\u00D7\u2190\u2192\s]+(?:\s+[^\p{ASCII}\u2013\u2014\u2018\u2019\u201C\u201D\u2026\u2032\u00AB\u00BB\u00D7\u2190\u2192\s]+)*)/gu, (run) => (/\p{L}/u.test(run) ? ' non latin text ' : ' '))
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u201C\u201D\u00AB\u00BB]/g, ' ')
    // Linear-time markdown fence & formatting strip (no quadratic [\s\S]*? backtracking)
    .replace(/```[A-Za-z0-9_-]*\n?/g, ' ')
    .replace(/```/g, ' ')
    .replace(/[`*_~]+/g, ' ');

  // Settled rule 12: lone "-" speaks "dash" instead of collapsing to silence
  if (s.trim() === '-') return { text: 'dash', fallbackRewrites: 0, spelledWords: [] };

  // Q2: Markdown bullet/list markers (`Done:\n- one\n- two`, `- first\n- second`) before whitespace collapsing
  s = s
    .replace(/([:;,])[ \t]*\n[ \t]*-[ \t]+/g, '$1 ')
    .replace(/\n[ \t]*-[ \t]+/g, ', ')
    .replace(/^[ \t]*-[ \t]+/gm, '')
    // Numeric en-dash ranges (`8–12`) before general en/em-dash pause conversion
    .replace(/(\d+)[ \t]*\u2013[ \t]*(\d+)/g, '$1 to $2')
    // Em-dash and en-dash become a natural spoken pause (never glued to words)
    .replace(/[ \t]*[\u2014\u2013][ \t]*/g, ', ')
    .replace(/\u2026/g, '...')
    // Hex literals (`0x1f`, `0x04034b50`) before multiplication `0x0` matching
    .replace(/\b0x([0-9a-fA-F]+)\b/g, (_m, hex: string) => `zero x ${spellCharacters(hex)}`)
    // Multiplication sign / arrows / comparison operators
    .replace(/(\d)[ \t]*[×x][ \t]*(\d)/gi, '$1 by $2')
    .replace(/(\d+(?:\.\d+)?)[ \t]*×/g, '$1 times')
    .replace(/=>|->|→/g, ' to ')
    .replace(/<-|←/g, ' from ')
    .replace(/===/g, ' strict equals ')
    .replace(/!==/g, ' not equals ')
    .replace(/==/g, ' equals ')
    .replace(/!=/g, ' not equals ')
    .replace(/>=/g, ' greater than or equal to ')
    .replace(/<=/g, ' less than or equal to ')
    .replace(/&&/g, ' and ')
    .replace(/\|\|/g, ' or ');

  // 2. Full URLs (http://127.0.0.1:4871/api/voice/setup -> "http 127 dot 0 dot 0 dot 1 port 4871 slash api slash voice slash setup")
  s = s.replace(/\b(https?):\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?(\/[^\s,;)"]*)?/gi, (_m, proto: string, host: string, port?: string, rest?: string) => {
    const base = `${proto.toLowerCase()} ${speakHostPort(host, port)}`;
    return rest && rest !== '/' ? `${base} ${speakPathOrFile(rest)}` : base;
  });

  // 3. Bare host:port (127.0.0.1:4871, localhost:8093)
  s = s.replace(/\b((?:\d{1,3}\.){3}\d{1,3}|localhost):(\d{1,5})\b/gi, (_m, host: string, port: string) => speakHostPort(host, port));

  // 4. Bare IPv4 addresses (127.0.0.1)
  s = s.replace(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g, (_m, ip: string) => ip.split('.').map((p) => integerToWords(p)).join(' dot '));

  // 5. Well-known dotted product/engine names before generic file-extension splitting
  s = s
    .replace(/\bspeech\.cpp\b/gi, 'speech c p p')
    .replace(/\baudio\.cpp\b/gi, 'audio c p p')
    .replace(/\bllama\.cpp\b/gi, 'llama c p p')
    .replace(/\bnode\.js\b/gi, 'node j s')
    .replace(/\bthree\.js\b/gi, 'three j s')
    .replace(/\bpdf\.js\b/gi, 'p d f j s')
    .replace(/\bnext\.js\b/gi, 'next j s')
    .replace(/\bvue\.js\b/gi, 'view j s')
    .replace(/\bexpress\.js\b/gi, 'express j s')
    .replace(/\bc\+\+/gi, 'c plus plus')
    .replace(/\bc#/gi, 'c sharp')
    .replace(/\bf#/gi, 'f sharp');

  // 6. Semantic versions (`v0.11.0`, `v1.0`, `2.0.1`)
  s = s.replace(/\b(v)(\d+\.\d+(?:\.\d+)?)\b/gi, (_m, _v: string, ver: string) => speakVersion(true, ver));
  s = s.replace(/\b(\d+\.\d+\.\d+)\b/g, (_m, ver: string) => speakVersion(false, ver));

  // 7. ISO dates (`2026-11-27` -> `twenty twenty six, eleven, twenty seven`)
  s = s.replace(/\b(20\d{2}|19\d{2})-(\d{2})-(\d{2})\b/g, (_m, y: string, mo: string, d: string) => `${yearToWords(Number(y))}, ${integerToWords(String(Number(mo)))}, ${integerToWords(String(Number(d)))}`);

  // 8. Windows paths, Unix paths, and dotted file names / extensions
  // Windows absolute paths (C:\Users\you\bar.ts)
  s = s.replace(/\b[A-Za-z]:\\[^\s,;)"']+/g, (m) => speakPathOrFile(m));
  // Relative slash paths (`server/voice/setup.ts`, `qa/fake-server.mjs`, `/api/voice/setup`)
  s = s.replace(/(?:^|(?<=\s))\/?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+/g, (m) => speakPathOrFile(m));
  // Dotted hidden/extension tokens (`.voice.gguf`, `.tar.bz2`, `.wav`, `.txt`, `host.ts`, `speech.exe`)
  s = s.replace(/\b[A-Za-z0-9_-]+\.(?:tar\.bz2|tar\.gz|voice\.gguf|d\.ts|tsx?|jsx?|mjs|cjs|json[l]?|md|txt|css|scss|html|ya?ml|toml|xml|svg|png|jpe?g|webp|wav|mp3|gguf|onnx|bin|exe|dll|ps1|sh|py|rs|go|cpp|hpp|sql|db|vscdb|zip|tar|bz2|gz|log|key|env|lock)\b/gi, (m) => speakPathOrFile(m));
  s = s.replace(/(^|\s)\.(tar\.bz2|tar\.gz|voice\.gguf|wav|txt|gguf|onnx|json|ts|tsx|js|mjs|exe|env|tmp)\b/gi, (_m, lead: string, ext: string) => `${lead}${speakPathOrFile(`.${ext}`).trim()}`);

  // 9. Git SHAs: require >= 2 digits AND >= 1 hex letter a-f so words like `face2face` are never treated as hashes.
  // A hash is always spoken as a hash (all chars, preserving leading zeros like `cafe0012` and `add1234`).
  // Full 40/64-char SHAs speak their 8-char short prefix; short 7-12 char SHAs spell all characters (never lopping a char).
  s = s
    .replace(/\b(?=(?:[a-f]*\d){2})(?=[0-9a-f]*[a-f])[0-9a-f]{40}(?:[0-9a-f]{24})?\b/g, (hash) => spellCharacters(hash.slice(0, 8)))
    .replace(/\b(?=(?:[a-f]*\d){2})(?=[0-9a-f]*[a-f])[0-9a-f]{7,12}\b/g, (hash) => spellCharacters(hash));

  // 10. Decades (Q4: before `s` -> `seconds`), currency, percentages, tilde approximations, model parameter sizes, and glued units
  s = s
    .replace(/\b((?:19|20)[0-9]0)s\b/gi, (_m, y: string) => fourDigitDecadeToWords(Number(y)))
    .replace(/(^|[\s(])'(20|30|40|50|60|70|80|90)s\b/gi, (_m, lead: string, d: string) => `${lead}${DECADE_WORDS[Number(d)]!}`)
    .replace(/\b(the|early|mid|late|classic|retro|in)([ \t-]+)(20|30|40|50|60|70|80|90)s\b/gi, (_m, lead: string, _sep: string, d: string) => `${lead} ${DECADE_WORDS[Number(d)]!}`)
    .replace(/\$(\d[\d,]*(?:\.\d+)?)\b/g, (_m, n: string) => `${numberToWords(n)} dollars`)
    .replace(/(\d[\d,]*(?:\.\d+)?)%/g, (_m, n: string) => `${numberToWords(n)} percent`)
    .replace(/~(\d)/g, 'about $1')
    // Model parameter sizes (e.g. `-35B`, `-0.6B`, `A3B`) before generic `B` -> `bytes` (so `512B` speaks "five hundred twelve bytes")
    .replace(/(?<=-)(\d+(?:\.\d+)?)B\b/g, (_m, n: string) => `${numberToWords(n)} billion`)
    .replace(/\bA(\d+(?:\.\d+)?)B\b/g, (_m, n: string) => `a ${numberToWords(n)} billion`)
    .replace(/\b(\d[\d,]*(?:\.\d+)?)([A-Za-z]{1,4})\b/g, (_full, num: string, unit: string) => {
      const lowUnit = unit.toLowerCase();
      if (ORDINALS[`${num}${lowUnit}`]) return ORDINALS[`${num}${lowUnit}`]!;
      if (NUMBER_UNITS[lowUnit]) return `${numberToWords(num)} ${NUMBER_UNITS[lowUnit]}`;
      // V10 invariant: never blindly spell a dictionary word next to a digit (`10bit`, `3way`, `4card`); let vocab lookup decide
      return `${numberToWords(num)} ${unit}`;
    });

  // 11. Model quant / version tags with underscores or hyphens (`Q4_K_S`, `Q6_K`, `v1_0`, `SHA-256`, `UTF-8`, `Apache-2.0`, `Kokoro-82M`)
  s = s
    .replace(/\bSHA-?256\b/gi, 'sha two fifty six')
    .replace(/\bUTF-?8\b/gi, 'u t f eight')
    .replace(/\bGPL-?3\.0\b/gi, 'g p l three point zero')
    .replace(/\bGPL-?3\b/gi, 'g p l three')
    .replace(/\bApache-?2\.0\b/gi, 'apache two point zero')
    .replace(/\bApache-?2\b/gi, 'apache two')
    .replace(/\bCC[\s-]BY[\s-]4\.0\b/gi, 'c c by four point zero')
    .replace(/\bCC[\s-]BY[\s-]4\b/gi, 'c c by four')
    .replace(/\b([A-Za-z])(\d+)_([A-Za-z0-9_]+)\b/g, (_m, a: string, d: string, rest: string) => `${a.toLowerCase()} ${integerToWords(d)} ${rest.replace(/_/g, ' ')}`)
    .replace(/\bv(\d+)_(\d+)\b/gi, (_m, a: string, b: string) => `version ${integerToWords(a)} point ${integerToWords(b)}`);

  // 12. Remaining standalone symbols, CLI flags, ranges, subtraction, prose dashes, and numbers (Q2, Q3, settled rules)
  s = s
    .replace(/&/g, ' and ')
    .replace(/\+/g, ' plus ')
    .replace(/@/g, ' at ')
    .replace(/#/g, ' hash ')
    .replace(/[/_\\|]+/g, ' ')
    // CLI double-dash flags (`--flag`, `--with-heavy`, `--noEmit`) and bare `--` separator
    .replace(/(^|[\s(])--([A-Za-z][A-Za-z0-9-]*)/g, (_m, lead: string, flag: string) => `${lead}dash dash ${flag.replace(/-/g, ' ')}`)
    .replace(/(^|[ \t])--(?=[ \t]|$)/g, '$1dash dash')
    // Collapsed list marker after colon/semicolon (e.g. `Done: - one - two` after splitter.ts flattens newlines)
    .replace(/([:;])[ \t]+-[ \t]+/g, '$1 ')
    // Q2: Spaced numeric range before a unit/measure (`8 - 12 GB`, `8 - 12 ms`, `8 - 12 percent`) -> `to`
    .replace(/\b(\d+(?:\.\d+)?)[ \t]+-[ \t]+(\d+(?:\.\d+)?)(?=[ \t]+(?:gb|gib|mb|mib|kb|kib|tb|tib|b|ms|us|ns|s|sec|seconds?|min|mins|minutes?|hr|hrs|hours?|hz|khz|mhz|ghz|mbps|gbps|kbps|fps|px|x|k|m|vram|ram|percent|dollars|bytes|gigabytes|megabytes|kilobytes|terabytes|gibibytes|mebibytes|kibibytes|milliseconds|microseconds|nanoseconds|times|cores?|threads?|chars?|characters?|words?|items?|files?|tests?|cards?)\b)/gi, '$1 to $2')
    // Q2: Spaced subtraction on the SAME line (`[ \t]+`, never across newlines) ONLY between numbers or single-letter math vars
    .replace(/(?<![A-Za-z0-9_])(\d[\d,]*(?:\.\d+)?)[ \t]+-[ \t]+(\d[\d,]*(?:\.\d+)?)\b/g, '$1 minus $2')
    .replace(/(?<![A-Za-z0-9_])([a-zA-Z])[ \t]+-[ \t]+(\d[\d,]*(?:\.\d+)?)\b/g, '$1 minus $2')
    .replace(/(?<![A-Za-z0-9_])(\d[\d,]*(?:\.\d+)?)[ \t]+-[ \t]+([a-zA-Z])(?![A-Za-z0-9_])/g, '$1 minus $2')
    .replace(/(?<![A-Za-z0-9_])([a-zA-Z])[ \t]+-[ \t]+([a-zA-Z])(?![A-Za-z0-9_])/g, '$1 minus $2')
    // Q2: Remaining spaced hyphen between words (`Kokoro - the small voice`, `one - two`) is a prose pause, never "minus"
    .replace(/[ \t]+-[ \t]+/g, ', ')
    // Q3: Tight single-letter math variable minus number (`n-1`, `x-1`, `i-1`, `N-1`) -> `minus`
    .replace(/(?<![A-Za-z0-9_])([a-zNXY])-(\d+(?:\.\d+)?)(?![A-Za-z0-9])/g, '$1 minus $2')
    // Leading unary minus before a number (`-1`, `-3.5`, `(-5)`, `=-1`) -> `minus <number>`
    .replace(/(^|[\s(,:=<>+*/])-(\d[\d,]*(?:\.\d+)?)\b/g, (_m, lead: string, n: string) => `${lead}minus ${numberToWords(n)}`)
    // Tight hyphenated numeric range (`8-12`, `0-53`) with no spaces around hyphen -> `8 to 12`
    .replace(/(^|[\s(])(\d+)-(\d+)\b/g, '$1$2 to $3')
    // Tight word/letter compounds (`x-y`, `voice-setup`) -> plain space
    .replace(/-/g, ' ')
    // Meaningful glued symbols are spoken aloud rather than silently dropped (`x=5`, `a^b`, `$HOME`, `created%`)
    .replace(/=/g, ' equals ')
    .replace(/\^/g, ' caret ')
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, ' dollar $1 ')
    .replace(/\$/g, ' dollar ')
    .replace(/%/g, ' percent ')
    // Structural brackets, quotes, and bullet separators -> clean spacing so nothing glues onto a lexicon word
    .replace(/[()[\]{}"<>\u00B7\u2022\u00A0]/g, ' ')
    // Internal commas between letters (`foo,created` -> `foo, created`) without touching thousands separators (`1,900`)
    .replace(/([A-Za-z]),([A-Za-z])/g, '$1, $2')
    // Standalone dots not between digits (e.g. `...` -> `.`)
    .replace(/\.{2,}/g, '.')
    // Standalone numbers with commas or decimals (`349,886,476`, `0.87`, `4871`)
    .replace(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/g, (n) => numberToWords(n))
    .replace(/\b\d+\.\d+\b/g, (n) => numberToWords(n))
    .replace(/\b(\d+(?:st|nd|rd|th))\b/gi, (m) => ORDINALS[m.toLowerCase()] ?? `${integerToWords(m.slice(0, -2))} ${m.slice(-2)}`)
    .replace(/\b\d+\b/g, (n) => integerToWords(n));

  // 13. Split camelCase/PascalCase identifiers (`ensureVoiceGguf` -> `ensure Voice Gguf`)
  // Only split tokens that have internal uppercase or mixed letter/digit boundaries
  const rawTokens = s.split(/\s+/).filter(Boolean);
  const expandedTokens: string[] = [];
  for (const tok of rawTokens) {
    // Peel allowed trailing punctuation (`, . ! ? ; :`)
    const punctMatch = ALLOWED_TRAILING_PUNCT.exec(tok);
    const punct = punctMatch ? punctMatch[0] : '';
    const body = punct ? tok.slice(0, -punct.length) : tok;
    // Strip any leading punctuation left over (e.g. `,foo` or `:bar` or `-`)
    const cleanBody = body.replace(/^[^A-Za-z0-9']+/, '').replace(/[^A-Za-z0-9'.]+$/, '');
    if (!cleanBody) {
      // Attach trailing sentence punctuation to previous token if present
      if (punct && expandedTokens.length > 0 && !ALLOWED_TRAILING_PUNCT.test(expandedTokens[expandedTokens.length - 1]!)) {
        expandedTokens[expandedTokens.length - 1] = `${expandedTokens[expandedTokens.length - 1]}${punct}`;
      }
      continue;
    }
    // Handle remaining internal dots/colons (e.g. `foo.bar` -> `foo dot bar`)
    const segments = cleanBody.split(/[.:;!?]+/).filter(Boolean);
    const words: string[] = [];
    for (let i = 0; i < segments.length; i++) {
      if (i > 0) words.push('dot');
      const seg = segments[i]!;
      // V10 invariant: a word found in `vocab` (even in mixed case like `GitHub`, `TypeScript`, `OpenAI`) is NEVER split or spelled
      const segLow = seg.replace(/^'+|'+$/g, '').toLowerCase();
      if (vocab && segLow && vocab.has(segLow)) {
        words.push(segLow);
        continue;
      }
      const parts = splitCamelCase(seg).split(/\s+/).filter(Boolean);
      for (const part of parts) {
        if (/^\d+$/.test(part)) words.push(...integerToWords(part).split(' '));
        else words.push(part);
      }
    }
    if (!words.length) continue;
    if (punct) words[words.length - 1] = `${words[words.length - 1]}${punct}`;
    expandedTokens.push(...words);
  }

  // 14. Guaranteed zero-drop vocabulary pass (when `vocab` is provided)
  let fallbackRewrites = 0;
  const spelledWords: string[] = [];
  const finalTokens: string[] = [];
  for (const tok of expandedTokens) {
    const punctMatch = ALLOWED_TRAILING_PUNCT.exec(tok);
    const punct = punctMatch ? punctMatch[0] : '';
    const word = punct ? tok.slice(0, -punct.length) : tok;
    if (!word) continue;
    if (!vocab) {
      finalTokens.push(punct ? `${word}${punct}` : word);
      continue;
    }
    const low = word.replace(/^'+|'+$/g, '').toLowerCase();
    if (low && vocab.has(low)) {
      finalTokens.push(punct ? `${low}${punct}` : low);
      continue;
    }
    const localSpelled: string[] = [];
    const resolved = resolveWord(word, vocab, localSpelled);
    for (const sw of localSpelled) if (!spelledWords.includes(sw)) spelledWords.push(sw);
    if (resolved) {
      fallbackRewrites += 1;
      const pieces = resolved.split(/\s+/).filter(Boolean);
      if (pieces.length) {
        if (punct) pieces[pieces.length - 1] = `${pieces[pieces.length - 1]}${punct}`;
        finalTokens.push(...pieces);
      }
    }
  }

  return { text: finalTokens.join(' '), fallbackRewrites, spelledWords };
}

/**
 * Deterministic drop detector mirroring `sherpa-onnx` `TokenizeFromLexiconStr`: splits on whitespace, strips only
 * trailing `, . ! ? ; :`, lowercases, and returns every token absent from `vocab`.
 * An empty array proves zero words will be skipped by Kokoro-82M.
 */
export function findKokoroOovWords(normalizedText: string, vocab: ReadonlySet<string>): string[] {
  const dropped: string[] = [];
  for (const raw of normalizedText.split(/\s+/).filter(Boolean)) {
    const word = raw.replace(ALLOWED_TRAILING_PUNCT, '').toLowerCase();
    if (!word) continue;
    if (!vocab.has(word)) dropped.push(raw);
  }
  return dropped;
}
