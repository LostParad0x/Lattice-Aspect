/**
 * The patch text Codex's apply_patch and Hermes' patch tool write (2026-12-01, a real Hermes approval carried it whole and its
 * card showed it raw). The format, as Hermes' own parser reads it (hermes-agent tools/patch_parser.py, "V4A patch parser
 * (codex, cline)"): `*** Begin Patch` and `*** End Patch` around operations, each starting at column 0:
 * - `*** Update File: <path>` and hunks: `@@` (a hint may follow it), then ` ` context, `-` removed and `+` added lines; a
 *   line with none of those signs is context; a `\` line ("No newline at end of file") is skipped. Codex follows the
 *   update with `*** Move to: <path>` when the file is renamed (server/activity/normalize.ts patchFiles reads the same);
 * - `*** Add File: <path>` and its `+` lines;
 * - `*** Delete File: <path>`;
 * - `*** Move File: <from> -> <to>` (Hermes).
 * Pure: parsePatchText gives each file's operation and its lines, or undefined for a text that is not such a patch (no Begin
 * marker, no operation, an update with no lines, an operation with no path), and then a caller shows the text as it is.
 */
export type PatchOp = 'update' | 'add' | 'delete' | 'move';
export interface PatchLine { t: 'add' | 'del' | 'ctx' | 'hunk'; s: string }
export interface PatchFile { path: string; op: PatchOp; to?: string; lines: PatchLine[] }

const BEGIN = /^\*\*\*\s*Begin\s+Patch\s*$/, END = /^\*\*\*\s*End\s+Patch\s*$/;
const OPS: Array<[PatchOp, RegExp]> = [['update', /^\*\*\*\s*Update\s+File:\s*(.+?)\s*$/], ['add', /^\*\*\*\s*Add\s+File:\s*(.+?)\s*$/], ['delete', /^\*\*\*\s*Delete\s+File:\s*(.+?)\s*$/], ['move', /^\*\*\*\s*Move\s+File:\s*(.+?)\s*->\s*(.+?)\s*$/]];
const MOVE_TO = /^\*\*\*\s*Move\s+to:\s*(.+?)\s*$/;

export function parsePatchText(text: string | undefined): PatchFile[] | undefined {
  if (typeof text !== 'string' || text.length > 400_000) return undefined;
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  const start = lines.findIndex((l) => BEGIN.test(l));
  if (start < 0) return undefined;
  const end = lines.findIndex((l, i) => i > start && END.test(l));
  const out: PatchFile[] = [];
  let cur: PatchFile | undefined, closed = false;
  for (const line of lines.slice(start + 1, end < 0 ? lines.length : end)) {
    const op = OPS.map(([kind, rx]) => [kind, rx.exec(line)] as const).find(([, m]) => m);
    if (op) {
      const [kind, m] = op;
      cur = { path: m![1]!, op: kind, lines: [], ...(kind === 'move' ? { to: m![2]! } : {}) };
      out.push(cur);
      // a deletion and Hermes' move are whole in their line; nothing after them belongs to them
      closed = kind === 'delete' || kind === 'move';
      if (out.length > 200) return undefined;
      continue;
    }
    const mv = MOVE_TO.exec(line);
    if (mv && cur?.op === 'update') { cur.op = 'move'; cur.to = mv[1]!; continue; }
    if (!cur || closed) continue;
    if (line.startsWith('@@')) { if (cur.lines.length) cur.lines.push({ t: 'hunk', s: line.slice(2).replace(/@@\s*$/, '').trim() }); continue; }
    if (!line) continue;
    if (line[0] === '+') cur.lines.push({ t: 'add', s: line.slice(1) });
    else if (line[0] === '-') cur.lines.push({ t: 'del', s: line.slice(1) });
    else if (line[0] === ' ') cur.lines.push({ t: 'ctx', s: line.slice(1) });
    else if (line[0] !== '\\') cur.lines.push({ t: 'ctx', s: line });
  }
  if (!out.length || out.some((f) => !f.path || (f.op === 'update' && !f.lines.length))) return undefined;
  return out;
}

/** A patch's counts for one file: its added and removed lines. */
export const patchCounts = (f: PatchFile): { added: number; removed: number } => ({ added: f.lines.filter((l) => l.t === 'add').length, removed: f.lines.filter((l) => l.t === 'del').length });
