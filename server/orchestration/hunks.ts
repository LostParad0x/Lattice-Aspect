import { createHash } from 'node:crypto';

/**
 * Per-hunk selection for integrating a teammate's worktree changes (2026-10-10). Hunks come from `git diff -U0` between
 * two blobs, read as raw bytes (latin1 strings, so CRLF, encodings and a missing final newline survive exactly). A subset
 * is applied to the base by replacing each chosen hunk's old lines with its new lines. A file offers hunk selection only
 * when applying every hunk reproduces the teammate's file byte for byte (verifiable), never on a guess.
 */
export interface Hunk {
  id: string; oldStart: number; oldLines: number; newStart: number; newLines: number;
  removed: string[]; added: string[]; oldNoEol: boolean; newNoEol: boolean;
}
interface Line { t: string; nl: boolean }

const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The hunks of one file's `git diff -U0` output (latin1). Anything before the first header is ignored. */
export function parseHunks(diff: string): Hunk[] {
  const out: Hunk[] = [];
  let cur: Omit<Hunk, 'id'> | undefined, last: '+' | '-' | undefined;
  const close = () => {
    if (!cur) return;
    const id = `h${out.length + 1}-${createHash('sha256').update(JSON.stringify([cur.oldStart, cur.oldLines, cur.removed, cur.added, cur.oldNoEol, cur.newNoEol])).digest('hex').slice(0, 8)}`;
    out.push({ id, ...cur }); cur = undefined;
  };
  const rows = diff.split('\n');
  if (rows.length && rows[rows.length - 1] === '') rows.pop();
  for (const row of rows) {
    const m = HEADER.exec(row);
    if (m) { close(); cur = { oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]), removed: [], added: [], oldNoEol: false, newNoEol: false }; last = undefined; continue; }
    if (!cur) continue;
    if (row.startsWith('-')) { cur.removed.push(row.slice(1)); last = '-'; }
    else if (row.startsWith('+')) { cur.added.push(row.slice(1)); last = '+'; }
    else if (row.startsWith('\\')) { if (last === '-') cur.oldNoEol = true; else if (last === '+') cur.newNoEol = true; }
  }
  close();
  return out;
}

function split(buf: Buffer): Line[] {
  if (!buf.length) return [];
  const parts = buf.toString('latin1').split('\n'), ends = parts[parts.length - 1] === '';
  if (ends) parts.pop();
  return parts.map((t, i) => ({ t, nl: i < parts.length - 1 || ends }));
}
const join = (lines: Line[]) => Buffer.from(lines.map(l => l.t + (l.nl ? '\n' : '')).join(''), 'latin1');

/** The base with the selected hunks applied (hunks never overlap; applied from the end so earlier offsets hold). */
export function applyHunks(base: Buffer, hunks: Hunk[], selected: ReadonlySet<string>): Buffer {
  const lines = split(base);
  const chosen = hunks.filter(h => selected.has(h.id)).sort((a, b) => b.oldStart - a.oldStart);
  for (const h of chosen) {
    const at = h.oldLines > 0 ? h.oldStart - 1 : h.oldStart;
    if (at < 0 || at + h.oldLines > lines.length) throw new Error('Hunk is outside the base file.');
    for (let i = 0; i < h.oldLines; i++) if (lines[at + i]!.t !== h.removed[i]) throw new Error('Hunk does not match the base file.');
    lines.splice(at, h.oldLines, ...h.added.map((t, i) => ({ t, nl: !(i === h.added.length - 1 && h.newNoEol) })));
  }
  return join(lines);
}

/** Whether these hunks are a faithful description of base → after (every hunk applied gives exactly after). */
export function verifiedHunks(base: Buffer, after: Buffer, hunks: Hunk[]): boolean {
  try { return hunks.length > 0 && applyHunks(base, hunks, new Set(hunks.map(h => h.id))).equals(after); } catch { return false; }
}

/** Up to `n` unchanged base lines around a hunk, for display only (UTF-8 decoded). */
export function hunkContext(base: Buffer, h: Hunk, n = 3): { before: string[]; after: string[] } {
  const lines = split(base).map(l => Buffer.from(l.t, 'latin1').toString('utf8'));
  const start = h.oldLines > 0 ? h.oldStart - 1 : h.oldStart, end = start + h.oldLines;
  return { before: lines.slice(Math.max(0, start - n), start), after: lines.slice(end, end + n) };
}
