/** `git status --porcelain=v1 --branch` in words, for the Diff review's side list (2026-12-17): the branch, then one row per
 * file with what happened to it. A line it can't read is kept as it came, so nothing Git reported is hidden. */
export interface GitStatusRow { path: string; words: string }
export interface GitStatusWords { branch?: string; rows: GitStatusRow[]; other: string[] }

const WORD: Record<string, string> = { M: 'changed', T: 'changed type', A: 'new', D: 'deleted', R: 'renamed', C: 'copied' };
const CONFLICT = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function wordsOf(x: string, y: string): string | undefined {
  if (x === '?' && y === '?') return 'new, not in Git yet';
  if (x === '!' && y === '!') return 'ignored';
  if (CONFLICT.has(x + y)) return 'conflict';
  const staged = x === ' ' ? undefined : WORD[x], open = y === ' ' ? undefined : WORD[y];
  if ((x !== ' ' && !staged) || (y !== ' ' && !open) || (!staged && !open)) return undefined;
  if (staged && open) return staged === open ? `${staged}, partly staged` : `${staged} (staged), then ${open}`;
  return staged ? `${staged}, staged` : open;
}

export function gitStatusWords(text: string): GitStatusWords {
  const out: GitStatusWords = { rows: [], other: [] };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim() === '(clean)') continue;
    if (line.startsWith('## ')) { out.branch = line.slice(3).replace(/\.\.\..*$/, '').replace(/^No commits yet on /, ''); continue; }
    const m = /^(.)(.) (.+)$/.exec(line), words = m ? wordsOf(m[1]!, m[2]!) : undefined;
    if (m && words) out.rows.push({ words, path: m[3]! }); else out.other.push(line);
  }
  return out;
}
