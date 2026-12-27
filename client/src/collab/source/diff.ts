import { splitDiff } from '../../panels/DiffReviewPanel';

/**
 * A proposal's unified diff (the engine's display patch: Git's text with each binary section replaced by one line), read
 * into files, hunks and numbered lines so the tab can show it unified or side by side and anchor a comment to a line.
 * The split into files is Diff review's own (`splitDiff`, client/src/panels/DiffReviewPanel.tsx); this file only numbers
 * what it splits. Pure, so the tests read it directly.
 */

export type LineKind = 'ctx' | 'add' | 'del';
export interface DiffLine { kind: LineKind; text: string; old: number | null; new: number | null }
export interface Hunk { header: string; lines: DiffLine[] }
export interface FileDiff {
  path: string;
  from: string | null;
  /** Git's own lines about the file (rename, mode, new or deleted file), in words below. */
  notes: string[];
  binary: boolean;
  hunks: Hunk[];
  adds: number;
  dels: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
export const BINARY_LINE = 'Binary file changed (not shown).';

/** The text of a page or pages of the diff, read into files. A trailing line still being received is left out by the caller. */
export function parseDiff(text: string): FileDiff[] {
  return splitDiff(text).map((part) => {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(part.lines[0] ?? '');
    const file: FileDiff = { path: part.file, from: head && head[1] !== head[2] ? head[1]! : null, notes: [], binary: false, hunks: [], adds: 0, dels: 0 };
    // the header's counts say how many old and new lines the hunk holds: a line past them is not the hunk's
    let hunk: Hunk | null = null, o = 0, n = 0, oldLeft = 0, newLeft = 0;
    for (const line of part.lines.slice(1)) {
      const h = HUNK_RE.exec(line);
      if (h) {
        hunk = { header: line, lines: [] }; file.hunks.push(hunk);
        o = Number(h[1]); n = Number(h[3]); oldLeft = h[2] === undefined ? 1 : Number(h[2]); newLeft = h[4] === undefined ? 1 : Number(h[4]);
        continue;
      }
      if (line === BINARY_LINE) { file.binary = true; continue; }
      if (!hunk || (oldLeft <= 0 && newLeft <= 0)) {
        if (/^rename from /.test(line)) file.from = line.slice('rename from '.length);
        else if (/^(old mode|new mode|new file mode|deleted file mode|similarity index|rename to|copy from|copy to) /.test(line)) file.notes.push(line);
        continue;
      }
      if (line.startsWith('\\')) continue; // "\ No newline at end of file"
      if (line.startsWith('+')) { hunk.lines.push({ kind: 'add', text: line.slice(1), old: null, new: n++ }); file.adds++; newLeft--; }
      else if (line.startsWith('-')) { hunk.lines.push({ kind: 'del', text: line.slice(1), old: o++, new: null }); file.dels++; oldLeft--; }
      else if (line.startsWith(' ') || line === '') { hunk.lines.push({ kind: 'ctx', text: line.slice(1), old: o++, new: n++ }); oldLeft--; newLeft--; }
    }
    return file;
  });
}

/** What has arrived so far, without a last line cut in the middle by the page boundary (kept for the next page). */
export function completeLines(text: string, more: boolean): string {
  if (!more) return text;
  const i = text.lastIndexOf('\n');
  return i < 0 ? '' : text.slice(0, i);
}

/** One row of the side-by-side view: the old line on the left and the new on the right, a change's removed and added lines paired. */
export interface SplitRow { left: DiffLine | null; right: DiffLine | null }

export function splitRows(hunk: Hunk): SplitRow[] {
  const rows: SplitRow[] = [];
  let dels: DiffLine[] = [], adds: DiffLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) rows.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = []; adds = [];
  };
  for (const l of hunk.lines) {
    if (l.kind === 'del') { if (adds.length) flush(); dels.push(l); }
    else if (l.kind === 'add') adds.push(l);
    else { flush(); rows.push({ left: l, right: l }); }
  }
  flush();
  return rows;
}

/** The anchor a comment on this line takes: the new side for added and unchanged lines, the old side for removed ones. */
export function anchorOf(path: string, line: DiffLine, prefer?: 'old' | 'new'): { path: string; line: number; side: 'old' | 'new' } {
  const side = prefer === 'old' && line.old !== null ? 'old' : prefer === 'new' && line.new !== null ? 'new' : line.new !== null ? 'new' : 'old';
  return { path, line: (side === 'new' ? line.new : line.old)!, side };
}

export const anchorKey = (a: { path: string; line: number; side: 'old' | 'new' }) => `${a.side}:${a.line}:${a.path}`;

/** A line read out: its number, what happened to it and its text (an empty line is said as such). */
export function lineLabel(l: DiffLine): string {
  const what = l.kind === 'add' ? `added, new line ${l.new}` : l.kind === 'del' ? `removed, old line ${l.old}` : `unchanged, line ${l.new}`;
  return `${what}: ${l.text.trim() ? l.text : 'empty line'}`;
}

/**
 * A suggested edit inside a comment's text: a fenced block marked "suggestion", the convention review tools use. The
 * route stores the comment as plain text; the tab shows the block as the line it would replace and the suggestion.
 */
const SUGGEST_RE = /^```suggestion\n([\s\S]*?)\n?```\s*$/m;
export function suggestionOf(body: string): { before: string; suggestion: string; after: string } | null {
  const m = SUGGEST_RE.exec(body);
  if (!m) return null;
  return { before: body.slice(0, m.index).trim(), suggestion: m[1] ?? '', after: body.slice(m.index + m[0].length).trim() };
}
export const suggestionText = (line: string) => '```suggestion\n' + line + '\n```';
