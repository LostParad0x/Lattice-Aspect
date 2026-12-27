/**
 * Text differences and the three-way merge for shared documents (BRIEF 7.2 steps 3 to 5). Nothing installed does a
 * line-based three-way merge (lib0's `diff` finds one changed region; there is no diff package), so this is a small
 * one: Myers' O(ND) line diff, each changed region narrowed to the characters that changed, and a merge that applies
 * changes that do not overlap and reports the rest as conflicts with every original kept.
 *
 * Offsets are UTF-16 code units, as Y.Text counts them, and an edit never splits a surrogate pair.
 */

/** Replace `[from, to)` of the old text with `insert`. Edits from one diff never overlap and are in ascending order. */
export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/** A changed region in line numbers: old lines `[aStart, aEnd)` became new lines `[bStart, bEnd)`. */
export interface LineHunk {
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

/** Lines with their endings kept, so joining them gives the text back exactly. */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) { lines.push(text.slice(start, i + 1)); start = i + 1; }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** Past this many differences the diff stops searching and reports the trimmed middle as one change (memory stays bounded). */
export const MAX_DIFF_DISTANCE = 2000;

function intern(a: string[], b: string[]): [Int32Array, Int32Array] {
  const ids = new Map<string, number>();
  const map = (lines: string[]): Int32Array => Int32Array.from(lines, (l) => { let id = ids.get(l); if (id === undefined) { id = ids.size; ids.set(l, id); } return id; });
  return [map(a), map(b)];
}

/** Myers' diff of two sequences; returns the matched pairs, or null past `maxD` differences. */
function myersMatches(a: Int32Array, b: Int32Array, maxD: number): Array<[number, number]> | null {
  const n = a.length, m = b.length, max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= Math.min(max, maxD); d++) {
    // The state before step d, for k in [-d-1, d+1]: what the backtrack reads.
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a.length, b.length);
    }
  }
  return null;
}

function backtrack(trace: Int32Array[], n: number, m: number): Array<[number, number]> {
  const matches: Array<[number, number]> = [];
  let x = n, y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const t = trace[d]!, at = (k: number): number => t[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK), prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; matches.push([x, y]); }
    x = prevX; y = prevY;
  }
  return matches.reverse();
}

/** The changed line regions between two line lists. Common leading and trailing lines are trimmed before searching. */
export function diffLines(a: string[], b: string[], maxD = MAX_DIFF_DISTANCE): LineHunk[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const aMid = a.slice(pre, a.length - suf), bMid = b.slice(pre, b.length - suf);
  if (!aMid.length && !bMid.length) return [];
  const [ia, ib] = intern(aMid, bMid);
  const matches = myersMatches(ia, ib, maxD) ?? [];
  const hunks: LineHunk[] = [];
  let i = 0, j = 0;
  for (const [x, y] of [...matches, [aMid.length, bMid.length] as [number, number]]) {
    if (x > i || y > j) hunks.push({ aStart: pre + i, aEnd: pre + x, bStart: pre + j, bEnd: pre + y });
    i = x + 1; j = y + 1;
  }
  return hunks;
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** The one changed region between two strings, by common prefix and suffix, never splitting a surrogate pair. */
export function narrow(a: string, b: string): { prefix: number; suffix: number } {
  let prefix = 0;
  const lim = Math.min(a.length, b.length);
  while (prefix < lim && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
  if (prefix > 0 && isHigh(a.charCodeAt(prefix - 1))) prefix--;
  let suffix = 0;
  while (suffix < lim - prefix && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) suffix++;
  if (suffix > 0 && isLow(a.charCodeAt(a.length - suffix))) suffix--;
  return { prefix, suffix };
}

/** The smallest edits (by line, then by character within each changed region) that turn `a` into `b`. */
export function diffText(a: string, b: string, maxD = MAX_DIFF_DISTANCE): TextEdit[] {
  if (a === b) return [];
  const al = splitLines(a), bl = splitLines(b);
  const aOff = offsets(al), bOff = offsets(bl);
  const edits: TextEdit[] = [];
  for (const h of diffLines(al, bl, maxD)) {
    const from = aOff[h.aStart]!, to = aOff[h.aEnd]!;
    const oldText = a.slice(from, to), newText = b.slice(bOff[h.bStart]!, bOff[h.bEnd]!);
    const { prefix, suffix } = narrow(oldText, newText);
    edits.push({ from: from + prefix, to: to - suffix, insert: newText.slice(prefix, newText.length - suffix) });
  }
  return edits;
}

/** Character offset of each line start, with the text's length at the end. */
export function offsets(lines: string[]): number[] {
  const out = new Array<number>(lines.length + 1);
  out[0] = 0;
  for (let i = 0; i < lines.length; i++) out[i + 1] = out[i]! + lines[i]!.length;
  return out;
}

/** Applies ascending, non-overlapping edits to a string. */
export function applyTextEdits(text: string, edits: readonly TextEdit[]): string {
  let out = '', at = 0;
  for (const e of edits) {
    if (e.from < at || e.to < e.from || e.to > text.length) throw new Error('edits overlap or fall outside the text');
    out += text.slice(at, e.from) + e.insert;
    at = e.to;
  }
  return out + text.slice(at);
}

export interface MergeConflict {
  base: [number, number];
  current: [number, number];
  proposed: [number, number];
}

export interface MergeResult {
  /** True when every change from both sides applied without overlap. */
  clean: boolean;
  /** The merged text when clean; when not, the text with the clean changes applied and the shared text in each conflict. */
  text: string;
  /** The text with both versions of each conflict, marked, for "keep both". */
  both: string;
  conflicts: MergeConflict[];
}

interface SideHunk extends LineHunk { side: 'current' | 'proposed' }

/**
 * Three-way merge by line. Changes from `current` and `proposed` that touch different base lines both apply. Changes
 * that overlap, or touch at the same point, are a conflict unless both sides made the identical change: deciding which
 * of two adjacent edits comes first is a guess, and a guess is not "unambiguous" (BRIEF 7.2 step 5).
 */
export function merge3(base: string, current: string, proposed: string, labels = { current: 'current', proposed: 'proposed' }): MergeResult {
  const bl = splitLines(base), cl = splitLines(current), pl = splitLines(proposed);
  const hunks: SideHunk[] = [
    ...diffLines(bl, cl).map((h) => ({ ...h, side: 'current' as const })),
    ...diffLines(bl, pl).map((h) => ({ ...h, side: 'proposed' as const })),
  ].sort((x, y) => x.aStart - y.aStart || x.aEnd - y.aEnd);
  const out: string[] = [], both: string[] = [], conflicts: MergeConflict[] = [];
  let at = 0, curDelta = 0, propDelta = 0;
  // Each side's hunks never touch one another (a diff's hunks are separated by an unchanged line), so a cluster of
  // touching hunks with both sides in it is exactly where the two sides' changes meet.
  for (let i = 0; i < hunks.length;) {
    const cluster = [hunks[i]!];
    const lo = hunks[i]!.aStart;
    let hi = hunks[i]!.aEnd;
    for (i++; i < hunks.length && hunks[i]!.aStart <= hi; i++) { cluster.push(hunks[i]!); hi = Math.max(hi, hunks[i]!.aEnd); }
    const same = bl.slice(at, lo);
    out.push(...same); both.push(...same);
    const cur = sideVersion(bl, cl, cluster.filter((h) => h.side === 'current'), lo, hi);
    const prop = sideVersion(bl, pl, cluster.filter((h) => h.side === 'proposed'), lo, hi);
    const curStart = lo + curDelta, propStart = lo + propDelta;
    const sides = new Set(cluster.map((h) => h.side));
    if (sides.size === 1 || cur.join('') === prop.join('')) {
      const taken = sides.has('proposed') ? prop : cur;
      out.push(...taken); both.push(...taken);
    } else {
      conflicts.push({ base: [lo, hi], current: [curStart, curStart + cur.length], proposed: [propStart, propStart + prop.length] });
      out.push(...cur);
      both.push(markerLine(`<<<<<<< ${labels.current}`), ...ensureEnds(cur), markerLine('======='), ...ensureEnds(prop), markerLine(`>>>>>>> ${labels.proposed}`));
    }
    curDelta += cur.length - (hi - lo); propDelta += prop.length - (hi - lo);
    at = hi;
  }
  const rest = bl.slice(at);
  out.push(...rest); both.push(...rest);
  return { clean: conflicts.length === 0, text: out.join(''), both: both.join(''), conflicts };
}

const markerLine = (text: string): string => `${text}\n`;
/** A block inside markers keeps its last line ending, so the next marker starts on its own line. */
const ensureEnds = (lines: string[]): string[] => lines.length && !lines[lines.length - 1]!.endsWith('\n') ? [...lines.slice(0, -1), `${lines[lines.length - 1]}\n`] : lines;

/** One side's lines for base lines `[lo, hi)`, applying that side's hunks inside the range. */
function sideVersion(bl: string[], sl: string[], hunks: LineHunk[], lo: number, hi: number): string[] {
  const out: string[] = [];
  let at = lo;
  for (const h of hunks) {
    out.push(...bl.slice(at, h.aStart), ...sl.slice(h.bStart, h.bEnd));
    at = h.aEnd;
  }
  out.push(...bl.slice(at, hi));
  return out;
}
