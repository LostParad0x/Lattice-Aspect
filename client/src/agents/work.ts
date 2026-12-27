import type { ManagedEvent } from '@shared/unified';
import { foldPlan, isPlanReadTool, isPlanTool, taskCallParts, taskCallWords, taskSubjectOf, taskWords } from '@shared/plan';
import { parsePatchText, patchCounts, type PatchFile } from '@shared/patch-text';
import type { Row, Step, StepRow, StepRun } from './steps';

/**
 * What one tool call did, as its events recorded it (2026-12-01, the turn as Beautiful UI's harness draws it: a fold line,
 * sentence rows with a target chip, rows that open, and file chips; THIRD_PARTY_NOTICES.md). Pure functions over the
 * managed transcript's events: nothing here invents a figure. A count is given only when the record holds every line it
 * counts, a time only when both ends of it were recorded, and a part with nothing more to say than its row does not open.
 *
 * What each runtime records (the adapters under server/agents/managed/; docs/UI-STANDARD.md, "An agent's turn", has the
 * table, measured 2026-12-01 in the adapters, their tests and the installed app's own record of managed conversations). Each
 * runtime's events are read by its own reader (READERS), so every runtime's rows are made the same way from what it holds:
 * - Claude Code: the call's whole input (`detail.arguments`: Bash's command and description, Edit's old and new strings,
 *   Write's content, Read's path, offset and limit) and, on the completed event, the result as the event's text; an MCP tool
 *   as `mcp__<server>__<tool>`.
 * - Codex: the whole item (`detail`): a command's command, aggregatedOutput and exitCode and its commandActions; a file
 *   change's changes, each with its path, kind and diff; a reasoning item's summary and content; an MCP call's server, tool,
 *   arguments and result.content; a dynamic tool's tool, arguments and contentItems; the app's own tools (`agentic_os_*`)
 *   and its host Git (`agentic_git_*`) with their arguments and output (since 2026-12-01).
 * - Local · Strata: the input on the started event (`detail.input`, each string cut to 400 characters and marked with an
 *   ellipsis), and ok, output (2,000 characters) and exitCode on the completed one; an MCP tool's mcpServer and mcpTool; the
 *   app's own tools by their bare names (vault_read…).
 * - Grok and Hermes (ACP): the call's title (Grok's is its tool's name, `read_file`; Hermes' a sentence), its kind and the
 *   paths it names, and since 2026-12-01 its rawInput (400 characters a string), output (2,000), exitCode and diffs.
 * - OpenCode: the call's kind and the paths it names; its adapter withholds titles, inputs and outputs by design
 *   (opencode.ts safeTool, opencode-acp.test.ts "redacts tool payloads").
 * - Gemini (agy): the tool's name and agy's tool_info (`detail.info`): read_file's Path, StartLine, EndLine and output "N
 *   lines, N bytes"; run_command's CommandLine and output ("Command … code N." and the output); write_file's Path;
 *   search_web's query; call_mcp_tool's ServerName, ToolName, Arguments and output. No error flag.
 * The service keeps each string of a record to 8,000 characters (server/agents/managed/record-text.ts RECORD_TEXT_MAX).
 */

/** A string the service may have cut at its record limit: counts from it are not given. */
export const RECORD_CUT = 8000;
/** Local · Strata shows each input string over 400 characters as its first 400 and an ellipsis (local.ts). */
const STRATA_CUT = 400;

export type DiffTone = 'add' | 'del' | 'ctx';
export interface DiffLine { t: DiffTone; s: string }
/** One file one call changed: its path, the added and removed line counts when the record supports them, the diff lines it
 * holds (possibly none), whether the record was cut, and what was done to the file. */
export interface FileEdit { path: string; added?: number; removed?: number; lines: DiffLine[]; cut?: true; op?: 'write' | 'update' | 'add' | 'delete' | 'move';
  /** The lines were read from the project by the service, not from the runtime's record (server/agents/managed/project-evidence.ts,
   * 2026-12-01), and what they were compared against: the text this reply last saw, HEAD, the file as the step began, a new
   * file, or nothing (unseen: no lines are shown). skipped: why no lines could be read (a binary or too large file). */
  fromProject?: 'seen' | 'head' | 'step-start' | 'new' | 'unseen'; skipped?: 'binary' | 'too-large' | 'unreadable' | 'gone' }
/** What a call recorded beyond its name: see the module's comment for which runtime records which. */
export interface StepWork {
  /** The call's own human description (Claude's Bash description, an ACP title). */
  desc?: string;
  /** What it acted on, whole: a path, a command, a pattern, a URL. */
  target?: string;
  /** Lines a whole-file write wrote, when its content is whole in the record. */
  written?: number;
  edits?: FileEdit[];
  /** A command's output or a failed call's error text, as recorded. */
  output?: string;
  exit?: number;
  /** A read's range in words ("lines 40 to 120"). */
  range?: string;
  /** Recorded reasoning text. */
  thought?: string;
  /** The first and newest times of this call's events, for a thought's length. */
  startedAt?: string; endedAt?: string;
  /** The call's other recorded arguments, as short readable lines. */
  args?: string[];
  /** The newest `change` event for this call (the Changes inspector pins it open by id). */
  changeEvent?: string;
  /** Codex's own reading of a command (its commandActions), when it is one read, search or listing. */
  action?: 'read' | 'search' | 'list';
  /** A plan call that wrote the whole list (TodoWrite, Codex's update_plan, the desktop app's update_plan with items): how
   * many steps, and each as "Done: …" lines (slice 3). A call that only moved the list along records no count. */
  planSteps?: number; planList?: string;
  /** A task-tool call (Claude Code's TaskCreate and TaskUpdate, 2026-12-01): the task it added or changed, as "Done: …"
   * when it set a status. */
  planTask?: string;
  /** A task-tool call's task: the id Claude Code gave it (a TaskUpdate's argument, a TaskCreate's result), its subject when
   * the call or the record names it (steps.ts fills a TaskUpdate's from the TaskCreate that made the task, third real turn
   * 2026-12-01), and the state a TaskUpdate moved it to, in words. */
  planTaskId?: string; planTaskSubject?: string; planTaskState?: string;
  /** A call through an MCP server, or one of the app's own tools by any runtime's name for it (mcpCallOf): the server and the
   * tool, and the row's label in words ("Notes · read note"). */
  mcp?: McpName;
  /** The target is a file or folder path (its chip shows the last segment), not a query or an id. */
  targetPath?: true;
  /** A read's size as the runtime reported it (agy: "120 lines, 4,210 bytes"). */
  readSize?: string;
  /** The output was cut by the runtime's adapter before the service kept it (agy, the ACP runtimes, Codex's host tools). */
  outputCut?: true;
  /** The record says the call failed though it holds no error flag (agy: its command's exit code was not 0). */
  bad?: true;
  /** The row's words when the runtime names no tool (OpenCode's calls of no stated kind: "Used a tool"). */
  plain?: string;
  /** A search's folder, and its result as the runtime said it ("found 3 matches", "6 matches"), with the matching lines it
   * recorded (2026-12-01: Grok's grep and Hermes' search_files hold them; the rows opened to raw parameters). */
  where?: string; result?: string; matches?: string;
  /** A read whose record holds the file's text (Grok's read_file, Hermes' read_file, Claude's Read): the text, its line
   * numbers taken off, and how many lines the runtime said it read. */
  readText?: string; readLines?: number;
  /** A skill the agent loaded (Hermes' skill_view): its name. */
  skill?: string;
  /** The adapter that wrote the call's events (recordRuntime), for words that name who recorded what. */
  runtime?: RecordRuntime;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const cutAt = (s: string, strata: boolean) => s.length >= RECORD_CUT || (strata && s.length === STRATA_CUT + 1 && s.endsWith('…'));
const linesOf = (s: string) => { const l = s.replace(/\r\n/g, '\n').split('\n'); if (l.length > 1 && l.at(-1) === '') l.pop(); return l; };

/** The rows of a line diff between two texts (the same lookahead as the Changes view's LineDiff, components/ui.tsx). */
export function lineDiff(a: string, b: string): DiffLine[] {
  // a text that ends with a newline has as many lines as newlines: "x\n" is one line, not "x" and an empty one (2026-12-01,
  // first real turn: a removed line counted twice and the hover showed an empty "−" line)
  const al = a ? linesOf(a) : [], bl = b ? linesOf(b) : [];
  const rows: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < al.length || j < bl.length) {
    if (i < al.length && j < bl.length && al[i] === bl[j]) { rows.push({ t: 'ctx', s: al[i]! }); i++; j++; continue; }
    const nextInB = i < al.length ? bl.slice(j, j + 40).indexOf(al[i]!) : -1;
    const nextInA = j < bl.length ? al.slice(i, i + 40).indexOf(bl[j]!) : -1;
    if (nextInB >= 0 && (nextInA < 0 || nextInB <= nextInA)) { for (let k = 0; k < nextInB; k++) rows.push({ t: 'add', s: bl[j + k]! }); j += nextInB; }
    else if (nextInA >= 0) { for (let k = 0; k < nextInA; k++) rows.push({ t: 'del', s: al[i + k]! }); i += nextInA; }
    else { if (i < al.length) rows.push({ t: 'del', s: al[i++]! }); if (j < bl.length) rows.push({ t: 'add', s: bl[j++]! }); }
  }
  return rows;
}

/** The lines of a unified diff (Codex's file change), file headers and hunk headers left out. */
export function unifiedLines(diff: string): DiffLine[] {
  const out: DiffLine[] = [];
  let inHunk = false;
  for (const line of linesOf(diff)) {
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk && /^(diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|similarity |rename )/.test(line)) continue;
    if (line.startsWith('\\')) continue;
    if (line.startsWith('+')) out.push({ t: 'add', s: line.slice(1) });
    else if (line.startsWith('-')) out.push({ t: 'del', s: line.slice(1) });
    else out.push({ t: 'ctx', s: line.startsWith(' ') ? line.slice(1) : line });
  }
  return out;
}

/** Whether an edit's old and new text are the same (CRLF or LF alike): such an edit is no change. */
const sameText = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');

/**
 * The one rule for a file's line counts (2026-12-01, first real turn: the chip, the hover, the work view and the source card
 * disagreed), used by each of them: the sum over the file's completed changes (a call with no result, a failed or refused
 * one, is not a completed change; an edit whose old and new text are the same changes nothing), added and removed apart,
 * each side given only while every counted change recorded it. edits: how many completed changes the sum is over (the
 * figures are not the file's net change, and the hover says so).
 */
export interface ChangeCount { completed: boolean; added?: number; removed?: number }
export function sumChanges(changes: readonly ChangeCount[]): { added?: number; removed?: number; edits: number } {
  const done = changes.filter((c) => c.completed);
  const added = done.every((c) => c.added !== undefined) ? done.reduce((n, c) => n + c.added!, 0) : undefined;
  const removed = done.every((c) => c.removed !== undefined) ? done.reduce((n, c) => n + c.removed!, 0) : undefined;
  return { edits: done.length, ...(done.length && added !== undefined ? { added } : {}), ...(done.length && removed !== undefined ? { removed } : {}) };
}

const counted = (lines: DiffLine[]) => ({ added: lines.filter((l) => l.t === 'add').length, removed: lines.filter((l) => l.t === 'del').length });

/** A text replaced by another (Claude's Edit, Strata's edit_file): its diff, counted unless cut or replaced everywhere. */
function replaced(path: string, before: unknown, after: unknown, all: boolean, strata: boolean): FileEdit {
  const a = typeof before === 'string' ? before : '', b = typeof after === 'string' ? after : '';
  const cut = cutAt(a, strata) || cutAt(b, strata), lines = lineDiff(a, b);
  return { path, lines, op: 'update', ...(cut ? { cut: true as const } : {}), ...(cut || all ? {} : counted(lines)) };
}
/** A whole file written (Claude's Write, Strata's write_file): every line added, counted unless cut. Lines it removed are
 * not recorded, so no removed count. */
function written(path: string, content: unknown, strata: boolean): FileEdit {
  const c = typeof content === 'string' ? content : '', cut = cutAt(c, strata), lines = c ? linesOf(c).map((s): DiffLine => ({ t: 'add', s })) : [];
  return { path, lines, op: 'write', ...(cut ? { cut: true as const } : { added: lines.length }) };
}
/** One of Codex's file changes: an update's unified diff, an added file's content, a deleted file's. */
function codexChange(c: Record<string, unknown>): FileEdit | undefined {
  const path = str(c.path);
  if (!path) return undefined;
  const kind = str(obj(c.kind)?.type) ?? str(c.kind), diff = typeof c.diff === 'string' ? c.diff : '', cut = cutAt(diff, false);
  let lines: DiffLine[];
  if (kind === 'add' || kind === 'delete') {
    const raw = linesOf(diff), sign = kind === 'add' ? '+' : '-', marked = raw.length > 0 && raw.every((l) => l.startsWith(sign));
    lines = diff ? raw.map((l): DiffLine => ({ t: kind === 'add' ? 'add' : 'del', s: marked ? l.slice(1) : l })) : [];
  } else lines = unifiedLines(diff);
  const op = kind === 'add' ? 'add' : kind === 'delete' ? 'delete' : str(obj(c.kind)?.move_path) ? 'move' : 'update';
  return { path, lines, op, ...(cut ? { cut: true as const } : diff ? counted(lines) : {}) };
}

/** agy's tool_info parameters that name what a call acts on, first found first: Path (read_file, write_file), CommandLine
 * (run_command) and query (search_web) are measured (2026-12-01); the rest are names agy's other tools are read by when
 * present. */
const AGY_TARGET = ['Path', 'AbsolutePath', 'TargetFile', 'File', 'CommandLine', 'Command', 'query', 'Query', 'Pattern', 'SearchPath', 'DirectoryPath', 'Url'];
const AGY_PATHS = new Set(['Path', 'AbsolutePath', 'TargetFile', 'File', 'SearchPath', 'DirectoryPath']);
/** The argument that says what a call acted on, first found first: a file before a command, a pattern before the folder it
 * searched (Grep's path then stays among the other arguments). */
const TARGET_KEYS = ['file_path', 'notebook_path', 'target_file', 'command', 'pattern', 'query', 'url', 'path'];
const SKIP_ARGS = new Set(['description', 'old_string', 'new_string', 'content', 'old_text', 'new_text', 'edits', 'new_source', 'replace_all', 'variant', 'is_background']);
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|avif|heic)$/i;
export const isImagePath = (p: string | undefined) => !!p && IMAGE.test(p.trim());

/** An argument value as a short readable line, or undefined for nothing worth a line. */
function argLine(key: string, v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const text = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : (() => { try { return JSON.stringify(v); } catch { return undefined; } })();
  if (!text) return undefined;
  const one = text.replace(/\s+/g, ' ').trim();
  return `${key}: ${one.length > 160 ? `${one.slice(0, 159)}…` : one}`;
}

/** The other arguments of a call as readable lines (at most 8), those it names in skip and the ones shown elsewhere left out. */
function argLines(args: Record<string, unknown>, skip: ReadonlySet<string>): string[] | undefined {
  const lines = Object.entries(args).filter(([k]) => !SKIP_ARGS.has(k) && !skip.has(k)).map(([k, v]) => argLine(k, v)).filter((x): x is string => !!x);
  return lines.length ? lines.slice(0, 8) : undefined;
}
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 160);
/** The paths an ACP runtime or OpenCode names for a call (its locations and its input's path fields). */
const pathsOf = (d: Record<string, unknown>) => (Array.isArray(d.paths) ? d.paths.filter((p): p is string => typeof p === 'string' && !!p.trim()) : []);
/** A call's arguments that name a file or folder: its chip shows the last segment. */
const PATH_KEYS = new Set(['file_path', 'notebook_path', 'target_file', 'path', 'folder', 'source', 'destination']);

/**
 * An MCP tool's name as people read it (2026-12-01, the owner on a Gemini turn whose rows read `call_mcp_tool`): the server's
 * name as people know it and the tool's name in plain words, "<server> · <tool>". The app's own servers (the tool bridge
 * agentic_os_tools, Claude's in-process agentic_os, Codex's agentic_os_ tools, Strata's own) are "Lattice", and its vault
 * tools "Notes" with their own words ("Notes · read note"); any other server is its name with its underscores and dashes as
 * spaces ("Node repl · js"); a tool's snake_case or camelCase name in lower-case words ("issues read").
 */
export interface McpName { server: string; tool: string; label: string }
const APP_SERVERS = new Set(['agentic_os', 'agentic_os_tools']);
/** The app's own tools by the bare names Local · Strata runs them under (server/vault, server/orchestration, …). */
const APP_TOOL = /^(vault_|team_|media_|local_models_|issues_|setup_)|^(lattice_app|request_network_access)$/;
const VAULT_WORDS: Record<string, string> = { vault_read: 'read note', vault_search: 'search notes', vault_list: 'list notes', vault_propose: 'propose a change' };
const words = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();
const capital = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
export function mcpName(server: string, tool: string): McpName {
  const s = server.trim().slice(0, 80), t = tool.trim().slice(0, 80);
  if (APP_SERVERS.has(s)) return { server: s, tool: t, label: t.startsWith('vault_') ? `Notes · ${VAULT_WORDS[t] ?? words(t.slice(6)).toLowerCase()}` : `Lattice · ${words(t).toLowerCase()}` };
  return { server: s, tool: t, label: `${capital(words(s))} · ${words(t).toLowerCase()}` };
}
/**
 * The MCP server and tool a call's name says, in every form a runtime writes it: Claude's and Strata's
 * `mcp__<server>__<tool>`, an ACP runtime's `<tool> (<server> MCP Server)` and `agentic_os_tools.<tool>` (or with / or :),
 * Codex's `agentic_os_<tool>` for the app's tools and `agentic_git_<command>` for its host Git (read only). agy's
 * call_mcp_tool names its server and tool in its parameters, and Codex's mcpToolCall in its item: those use mcpName.
 */
export function mcpCallOf(name: string | undefined): McpName | undefined {
  const n = name?.trim();
  if (!n) return undefined;
  let m = /^mcp__(.+?)__(.+)$/.exec(n);
  if (m) return mcpName(m[1]!, m[2]!);
  m = /^(\S+) \((.+) MCP Server\)$/.exec(n);
  if (m) return mcpName(m[2]!, m[1]!);
  m = /^(agentic_os_tools)[./:](\w+)$/.exec(n);
  if (m) return mcpName(m[1]!, m[2]!);
  m = /^agentic_git_(\w+)$/.exec(n);
  if (m) return { server: 'git', tool: n, label: `Git · ${words(m[1]!).toLowerCase()}` };
  m = /^agentic_os_(\w+)$/.exec(n);
  if (m && m[1] !== 'tools') return mcpName('agentic_os', m[1]!);
  return undefined;
}
/** An MCP call's facts from its arguments: the name, its main argument for the chip, and the rest as lines. */
const MAIN_KEYS = ['file_path', 'path', 'query', 'pattern', 'term', 'url', 'issue', 'id', 'run_id', 'folder', 'target', 'repo', 'title', 'name', 'prompt', 'command', 'action'];
function mcpFacts(mcp: McpName, args: Record<string, unknown>): Partial<StepWork> {
  const key = MAIN_KEYS.find((k) => str(args[k]) || typeof args[k] === 'number');
  const lines = argLines(args, new Set(key ? [key] : []));
  // args always set (undefined when none is left), so the lines another reading of the same arguments made are replaced
  return { mcp, ...(key ? { target: String(args[key]), targetPath: PATH_KEYS.has(key) ? true as const : undefined } : {}), args: lines };
}

/** Claude Code's and Strata's arguments: the description, what it acted on, a read's range, its edits and its other lines. */
function fromArgs(args: Record<string, unknown>, name: string, strata: boolean): Partial<StepWork> {
  const out: Partial<StepWork> = {}, lower = name.toLowerCase();
  if (str(args.description) && ['bash', 'powershell', 'task', 'agent'].includes(lower)) out.desc = oneLine(args.description as string);
  const targetKey = TARGET_KEYS.find((k) => str(args[k]));
  if (targetKey) { out.target = args[targetKey] as string; if (PATH_KEYS.has(targetKey)) out.targetPath = true; }
  const offset = typeof args.offset === 'number' ? args.offset : undefined, limit = typeof args.limit === 'number' ? args.limit : undefined;
  if (offset !== undefined || limit !== undefined) out.range = offset !== undefined && limit !== undefined ? `Lines ${offset} to ${offset + limit - 1}` : offset !== undefined ? `From line ${offset}` : `The first ${limit} lines`;
  const path = str(args.file_path) ?? str(args.path) ?? str(args.notebook_path);
  // an edit whose old and new text are identical changes nothing: it is not recorded as a change (sameText)
  if ((lower === 'edit' || lower === 'edit_file') && path && (typeof args.old_string === 'string' || typeof args.old_text === 'string')) { if (!sameText(args.old_string ?? args.old_text, args.new_string ?? args.new_text)) out.edits = [replaced(path, args.old_string ?? args.old_text, args.new_string ?? args.new_text, args.replace_all === true, strata)]; }
  else if (lower === 'multiedit' && path && Array.isArray(args.edits)) {
    const each = args.edits.map(obj).filter((x) => !!x && !sameText(x.old_string, x.new_string)).map((x) => replaced(path, x!.old_string, x!.new_string, x!.replace_all === true, false));
    const known = each.every((x) => x.added !== undefined);
    if (each.length) out.edits = [{ path, op: 'update', lines: each.flatMap((x) => x.lines), ...(each.some((x) => x.cut) ? { cut: true as const } : {}), ...(known ? { added: each.reduce((n, x) => n + x.added!, 0), removed: each.reduce((n, x) => n + x.removed!, 0) } : {}) }];
  } else if ((lower === 'write' || lower === 'write_file') && path && typeof args.content === 'string') { const f = written(path, args.content, strata); out.edits = [f]; if (f.added !== undefined) out.written = f.added; }
  // patch text (Codex's apply_patch input, Hermes' patch): each file it changes, with its lines and counts (shared/patch-text.ts)
  const patch = [args.input, args.patch].map((v) => (typeof v === 'string' ? parsePatchText(v) : undefined)).find(Boolean);
  if (patch && !out.edits) { out.edits = patch.map((f) => patchEdit(f, false)); delete out.target; }
  const lines = argLines(args, new Set([...(targetKey ? [targetKey] : []), 'file_path', 'offset', 'limit', ...(patch ? ['input', 'patch'] : [])]));
  if (lines) out.args = lines;
  return out;
}
/** One file of a patch as a call's edit: its lines (a hunk's start left out), its counts unless the text was cut. */
function patchEdit(f: PatchFile, cut: boolean): FileEdit {
  const lines = f.lines.filter((l) => l.t !== 'hunk').map((l): DiffLine => ({ t: l.t as DiffTone, s: l.s }));
  return { path: f.op === 'move' && f.to ? f.to : f.path, lines, op: f.op === 'add' ? 'add' : f.op === 'delete' ? 'delete' : f.op === 'move' ? 'move' : 'update', ...(cut ? { cut: true as const } : patchCounts(f)) };
}

/** The text of an MCP result's content blocks (Codex's mcpToolCall result.content, a dynamic tool's contentItems). */
const blockText = (v: unknown) => (Array.isArray(v) ? v.map(obj).filter((b): b is Record<string, unknown> => !!b && typeof b.text === 'string').map((b) => b.text as string).join('\n') : '') || undefined;
/** agy's command output: "Command … code N." first, then "Command output:" and the output (measured 2026-12-01). */
export function agyCommandOutput(text: string): { exit?: number; output?: string } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const m = /^Command\b.*\bcode (-?\d+)\b/i.exec(lines[0] ?? '');
  if (!m) return { output: text };
  let rest = lines.slice(1);
  while (rest.length && !rest[0]!.trim()) rest = rest.slice(1);
  if (/^Command output:\s*$/i.test(rest[0] ?? '')) rest = rest.slice(1);
  while (rest.length && !rest[0]!.trim()) rest = rest.slice(1);
  const output = rest.join('\n').replace(/\s+$/, '');
  return { exit: Number(m[1]), ...(output ? { output } : {}) };
}
const AGY_READ_SIZE = /^\d[\d,]* lines?, \d[\d,]* bytes?$/i;

/**
 * A command without the shell that wraps it (2026-12-01, Codex on Windows records `"C:\\WINDOWS\\System32\\WindowsPowerShell\\
 * v1.0\\powershell.exe" -NoProfile -Command "…"`, its backslashes doubled): PowerShell's -Command text with its quotes
 * unescaped, or a POSIX shell's -c / -lc text. Any other command is returned as it is.
 */
export function innerCommand(command: string): string {
  const ps = /^"?[^"\s]*?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-[A-Za-z]+\s+)*?-Command\s+"([\s\S]*)"\s*$/i.exec(command.trim());
  if (ps) return ps[1]!.replace(/\\"/g, '"');
  const sh = /^(?:\S*\/)?(?:bash|zsh|sh)(?:\.exe)?\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command.trim());
  return sh ? sh[2]! : command;
}
/** A Hermes title's tool and what it names ("terminal: git status --short + 3 commands" is terminal and the rest). */
export function hermesTool(title: string | undefined): { name: string; rest: string } | undefined {
  const m = title ? /^([a-z][a-z0-9_]*): ([\s\S]+)$/.exec(title.trim()) : null;
  return m ? { name: m[1]!, rest: m[2]!.trim() } : undefined;
}
/** Hermes' search as its start says it: "Searching for '<pattern>' (content|files) in <folder>". */
function hermesSearching(output: string): { pattern: string; where?: string; files: boolean } | undefined {
  const m = /^Searching for '([\s\S]*)' \((content|files)\)(?: in (.+))?$/.exec(output.trim());
  return m ? { pattern: m[1]!, files: m[2] === 'files', ...(m[3] ? { where: m[3].trim() } : {}) } : undefined;
}
/** What a search found, as its runtime said it: Hermes' JSON (total_count, matches_text) or its file list ("Found 31 files;
 * showing 20." and "- <path>" lines), Grok's "found 3 matches". */
function searchFound(output: string): { result?: string; matches?: string; files?: boolean } {
  const text = output.trim();
  if (text.startsWith('{')) {
    try {
      const j = JSON.parse(text) as Record<string, unknown>;
      const n = typeof j.total_count === 'number' ? j.total_count : undefined, m = typeof j.matches_text === 'string' ? j.matches_text : undefined;
      if (n !== undefined || m) return { ...(n !== undefined ? { result: n === 0 ? 'No matches' : plural(n, 'match', 'matches') } : {}), ...(m ? { matches: m } : {}) };
    } catch { /* not JSON after all */ }
  }
  const files = /^File search results\s*\n+(Found [^\n]+)\n+([\s\S]*)$/.exec(text);
  if (files) return { result: files[1]!.replace(/\.$/, ''), matches: files[2]!.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2)).join('\n'), files: true };
  if (/^(found \d+ (matches|match|files?)|no matches( found)?)\.?$/i.test(text)) return { result: capital(text.replace(/\.$/, '')) };
  return {};
}
/** A read's text from its record, its line numbers taken off: Grok's "1→…", Claude's "     1→…", Hermes' "Read <path> — N total
 * lines" with the text fenced and each line "1|…". Undefined for an output that is not a file's text. */
function readContents(output: string): { text: string; lines: number } | undefined {
  let body = output, total: number | undefined;
  const hermes = /^Read .+? — (\d+) total lines?\s*\n+(`{3,})[^\n]*\n([\s\S]*?)\n?\2\s*$/.exec(output.trim());
  if (hermes) { total = Number(hermes[1]); body = hermes[3]!; }
  const rows = linesOf(body);
  if (!rows.length) return undefined;
  const numbered = /^\s*\d+(→|\|)/;
  if (!hermes && !numbered.test(rows[0]!)) return undefined;
  const text = rows.map((l) => l.replace(/^\s*\d+(→|\|)/, '')).join('\n');
  return { text, lines: total ?? rows.length };
}
/** Hermes' terminal result: "terminal result\n- **output:** …\n- **exit_code:** N", its output cut when it says "truncated". */
function terminalResult(output: string): { output?: string; exit?: number; cut?: true } | undefined {
  const m = /^terminal result\s*\n- \*\*output:\*\*\s?([\s\S]*?)(?:\n- \*\*exit_code:\*\*\s*(-?\d+))?\s*$/.exec(output.replace(/\r\n/g, '\n').trim());
  if (!m) return undefined;
  const body = m[1]!.replace(/\s+$/, ''), cut = /\n\.\.\. \(\d[\d,]* chars total, truncated\)$/.test(body);
  return { ...(body ? { output: body.replace(/\n\.\.\. \(\d[\d,]* chars total, truncated\)$/, '') } : {}), ...(m[2] !== undefined ? { exit: Number(m[2]) } : {}), ...(cut ? { cut: true as const } : {}) };
}
/** The files an edit's output names on its "Files:" line (server/agents/managed/acp-turn.ts outputFiles, the same rule). */
export function outputFiles(output: string | undefined): string[] {
  const line = output?.split(/\r?\n/).find((l) => /^\s*Files?:\s*`/.test(l));
  if (!line) return [];
  return [...line.matchAll(/`([^`\r\n]{1,1024})`/g)].map((m) => m[1]!).filter((p) => /[\\/]/.test(p) || /\.\w{1,8}$/.test(p)).slice(0, 32);
}

/** The runtime whose adapter wrote an event, by the keys only its events carry (the module's comment). */
export type RecordRuntime = 'claude' | 'codex' | 'strata' | 'acp' | 'opencode' | 'agy';
export function recordRuntime(e: Pick<ManagedEvent, 'text' | 'detail'>): RecordRuntime {
  const d = (e.detail ?? {}) as Record<string, unknown>;
  if (typeof d.stepType === 'string' || obj(d.info)) return 'agy';
  if (str(d.type) || /^agentic_(os|git)_/.test(str(d.tool) ?? '')) return 'codex';
  if (str(d.name)) return 'claude';
  if (obj(d.input) || typeof d.ok === 'boolean' || str(d.mcpServer)) return 'strata';
  if (/^OpenCode /.test(e.text ?? '') && !str(d.tool)) return 'opencode';
  return str(d.tool) || str(d.toolKind) || obj(d.rawInput) ? 'acp' : 'claude';
}

type Reader = (e: ManagedEvent, d: Record<string, unknown>, name: string, prev: StepWork | undefined) => Partial<StepWork>;
const ended = (d: Record<string, unknown>) => d.phase === 'completed' || d.phase === 'failed';
/**
 * Each runtime's reader (2026-12-01): what its events hold, in the one shape every row is drawn from. A field a reader leaves
 * out keeps what an earlier event of the same call said; nothing is read that the runtime does not record.
 */
const READERS: Record<RecordRuntime, Reader> = {
  claude: (e, d, name) => {
    const args = obj(d.arguments) ?? {};
    const out = fromArgs(args, name, false);
    if (ended(d) && typeof d.name === 'string' && e.text && e.text !== 'Tool result' && e.text !== d.name) out.output = e.text;
    // a Read's result is the file's text, "     1→…" a line: its lines and how many (the same reading as every runtime's)
    if (name === 'Read' && out.output && d.error !== true) { const r = readContents(out.output); if (r) { out.readText = r.text; out.readLines = r.lines; } }
    const mcp = mcpCallOf(name);
    return mcp ? { ...out, ...mcpFacts(mcp, args) } : out;
  },
  codex: (_e, d, name) => {
    const type = str(d.type), args = obj(d.arguments) ?? {};
    const out = fromArgs(args, name, false);
    // a command as it would be typed (2026-12-01, a real turn showed `"C:\\WINDOWS\\…\\powershell.exe" -NoProfile -Command "…"`):
    // Codex's own reading of it (commandActions) names the inner command; else the wrapper is taken off it (innerCommand)
    const acts = Array.isArray(d.commandActions) ? d.commandActions.map(obj).filter(Boolean) as Record<string, unknown>[] : [];
    if (type === 'commandExecution' && str(d.command)) out.target = (acts.length === 1 ? str(acts[0]!.command) : undefined) ?? innerCommand(d.command as string);
    if (type === 'webSearch' && str(d.query)) out.target = d.query as string;
    // Codex's own reading of a command: one read, search or listing
    if (acts.length === 1) {
      const a = acts[0]!, t = str(a.type);
      if (t === 'read' || t === 'search' || t === 'listFiles') { out.action = t === 'listFiles' ? 'list' : t; const p = str(a.path) ?? str(a.query) ?? str(a.name); if (p) out.target = p; if (t !== 'search' && str(a.path)) out.targetPath = true; }
    }
    if (type === 'fileChange' && Array.isArray(d.changes)) {
      const files = d.changes.map(obj).filter(Boolean).map((c) => codexChange(c!)).filter((f): f is FileEdit => !!f);
      if (files.length) { out.edits = files; if (files.length === 1 && files[0]!.op === 'add' && files[0]!.added !== undefined) out.written = files[0]!.added; }
    }
    const output = str(d.aggregatedOutput) ?? str(d.output) ?? blockText(obj(d.result)?.content) ?? blockText(d.contentItems);
    if (output) out.output = output;
    if (typeof d.exitCode === 'number') out.exit = d.exitCode;
    if (d.outputCut === true) out.outputCut = true;
    const mcp = type === 'mcpToolCall' && str(d.server) && str(d.tool) ? mcpName(d.server as string, d.tool as string) : mcpCallOf(str(d.tool) ?? name);
    return mcp ? { ...out, ...mcpFacts(mcp, args) } : out;
  },
  strata: (e, d, name, prev) => {
    const args = obj(d.input) ?? {};
    const out = fromArgs(args, name, true);
    if (!out.target && str(d.path)) { out.target = d.path as string; out.targetPath = true; }
    if (!out.edits && !prev?.edits && e.kind === 'change' && str(d.path)) out.edits = [{ path: d.path as string, lines: [] }];
    if (str(d.output)) out.output = d.output as string;
    if (typeof d.exitCode === 'number') out.exit = d.exitCode;
    const mcp = str(d.mcpServer) && str(d.mcpTool) ? mcpName(d.mcpServer as string, d.mcpTool as string) : mcpCallOf(name) ?? (APP_TOOL.test(name) ? mcpName('agentic_os', name) : undefined);
    return mcp ? { ...out, ...mcpFacts(mcp, args) } : out;
  },
  acp: (_e, d, name, prev) => {
    const out: Partial<StepWork> = {}, title = str(d.tool), kind = str(d.toolKind), args = obj(d.rawInput) ?? {}, paths = pathsOf(d);
    // Hermes names a call "<its tool>: <what>" (terminal: git status, search_files: greeting, skill_view: tdd, read_file:
    // app.js; measured 2026-12-01), read by its tool below; Grok's title is its tool's name (read_file), not a description
    const tool = hermesTool(title);
    if (title && !tool && /\s/.test(title.trim()) && !/ MCP Server\)$/.test(title)) out.desc = oneLine(title);
    // the call's own description (Grok's run_terminal_command "Run the greeter script"), as Claude's Bash description is
    if (str(args.description) && (kind === 'execute' || /command|terminal|bash|shell/i.test(name))) out.desc = oneLine(args.description as string);
    const key = TARGET_KEYS.find((k) => str(args[k]));
    if (key) { out.target = args[key] as string; if (PATH_KEYS.has(key)) out.targetPath = true; }
    else if (paths[0]) { out.target = paths[0]; out.targetPath = true; }
    const lines = argLines(args, new Set([...(key ? [key] : []), 'path']));
    if (lines) out.args = lines;
    if (str(d.output)) out.output = d.output as string;
    if (d.outputCut === true) out.outputCut = true;
    if (typeof d.exitCode === 'number') out.exit = d.exitCode;
    const output = str(d.output), done = d.phase === 'completed' || d.phase === 'failed';
    // a search: its pattern, where it looked, and what it found, never its tool's own keys (variant: Grep, -i: false)
    if (kind === 'search' || /^(grep|glob|search_files)$/.test(tool?.name ?? name)) {
      out.args = undefined;
      const pattern = str(args.pattern) ?? str(args.query) ?? tool?.rest;
      if (pattern) { out.target = pattern; out.targetPath = undefined; }
      const where = str(args.path) ?? paths[0];
      if (where) out.where = where;
      const said = output ? hermesSearching(output) : undefined;
      if (said) { out.target = said.pattern; if (said.where) out.where = said.where; if (said.files) out.action = 'list'; out.output = undefined; }
      else if (output && done) { const found = searchFound(output); if (found.result) out.result = found.result; if (found.matches) out.matches = found.matches; if (found.files) out.action = 'list'; if (found.result || found.matches) out.output = undefined; }
    }
    // a read that holds the file's text: its lines without their numbers, and how many there are
    if ((kind === 'read' || tool?.name === 'read_file' || name === 'read_file') && output && done && tool?.name !== 'skill_view') { const r = readContents(output); if (r) { out.readText = r.text; out.readLines = r.lines; out.output = undefined; } }
    // Hermes' terminal: the whole command its start said ("$ git status --short && …"), its output and exit code from its
    // "terminal result" text
    if (tool?.name === 'terminal' || kind === 'execute') {
      const typed = output && !done ? /^\$ ([\s\S]+)$/.exec(output.trim())?.[1] : undefined;
      if (typed) { out.target = typed; out.targetPath = undefined; out.output = undefined; }
      else if (tool?.name === 'terminal' && !str(args.command) && !prev?.target) { out.target = tool.rest; out.targetPath = undefined; }
      const r = output && done ? terminalResult(output) : undefined;
      if (r) { out.output = r.output; if (r.exit !== undefined) out.exit = r.exit; if (r.cut) out.outputCut = true; }
    }
    if (tool?.name === 'skill_view') { out.skill = tool.rest; out.target = tool.rest; out.targetPath = undefined; if (!done) out.output = undefined; }
    const diffs = Array.isArray(d.diffs) ? d.diffs.map(obj).filter((x): x is Record<string, unknown> => !!x && !!str(x.path)) : [];
    if (diffs.length) out.edits = diffs.map((x) => {
      const cut = x.cut === true, f = typeof x.old === 'string' ? replaced(x.path as string, x.old, x.new, false, false) : written(x.path as string, x.new, false);
      return cut ? { path: f.path, lines: f.lines, cut: true as const, ...(f.op ? { op: f.op } : {}) } : f;
    });
    else if (!prev?.edits && kind && ['edit', 'delete', 'move'].includes(kind)) {
      // the files an edit names, else those its output names (Hermes' patch: "Files: `a`, `b`")
      const named = paths.length ? paths : outputFiles(output);
      if (named.length) out.edits = named.map((p) => ({ path: p, lines: [], op: kind === 'delete' ? 'delete' as const : kind === 'move' ? 'move' as const : 'update' as const }));
      if (!paths.length && named[0]) { out.target = named[0]; out.targetPath = true; }
      if (named.length && output && /^\s*(✅\s*)?\w+ completed for/i.test(output)) out.output = undefined;
    }
    const mcp = mcpCallOf(title ?? name);
    return mcp ? { ...out, ...mcpFacts(mcp, args) } : out;
  },
  opencode: (_e, d, _name, prev) => {
    // OpenCode's adapter keeps the call's kind and the paths inside its folder, and withholds its title, input and output
    const out: Partial<StepWork> = {}, kind = str(d.toolKind), paths = pathsOf(d);
    if (paths[0]) { out.target = paths[0]; out.targetPath = true; }
    if (!prev?.edits && paths.length && kind && ['edit', 'delete', 'move'].includes(kind)) out.edits = paths.map((p) => ({ path: p, lines: [], op: kind === 'delete' ? 'delete' as const : kind === 'move' ? 'move' as const : 'update' as const }));
    if (!kind || kind === 'tool') out.plain = 'Used a tool';
    return out;
  },
  agy: (e, d, name, prev) => {
    const info = obj(d.info) ?? {}, p = obj(info.parameters) ?? {}, output = str(info.output), lower = name.toLowerCase();
    const out: Partial<StepWork> = {};
    if (d.outputCut === true) out.outputCut = true;
    if (lower === 'call_mcp_tool') {
      const server = str(p.ServerName), tool = str(p.ToolName);
      if (output) out.output = output;
      return server && tool ? { ...out, ...mcpFacts(mcpName(server, tool), obj(p.Arguments) ?? {}) } : out;
    }
    const key = AGY_TARGET.find((k) => str(p[k]));
    if (key) { out.target = p[key] as string; if (AGY_PATHS.has(key)) out.targetPath = true; }
    const start = typeof p.StartLine === 'number' ? p.StartLine : undefined, end = typeof p.EndLine === 'number' ? p.EndLine : undefined;
    if (start !== undefined || end !== undefined) out.range = start !== undefined && end !== undefined ? `Lines ${start} to ${end}` : start !== undefined ? `From line ${start}` : `The first ${end} lines`;
    else if (typeof p.ByteOffset === 'number' && p.ByteOffset > 0) out.range = `From byte ${p.ByteOffset.toLocaleString('en')}`;
    if (output && AGY_READ_SIZE.test(output.trim())) out.readSize = output.trim();
    else if (output && (key === 'CommandLine' || key === 'Command' || lower === 'run_command')) {
      const c = agyCommandOutput(output);
      if (c.output) out.output = c.output;
      if (c.exit !== undefined) { out.exit = c.exit; if (c.exit !== 0) out.bad = true; }
    } else if (output) out.output = output;
    if (!prev?.edits && key && AGY_PATHS.has(key) && (e.kind === 'change' || /write|replace|edit/.test(lower))) out.edits = [{ path: p[key] as string, lines: [], op: /write/.test(lower) ? 'write' : 'update' }];
    const lines = argLines(p, new Set([...(key ? [key] : []), 'StartLine', 'EndLine', 'ByteOffset']));
    if (lines) out.args = lines;
    // how agy's own store says the step ended, when its stream never did (antigravity.ts agyStoredOutcomes): the error's words
    if (str(d.reason)) out.output = d.reason as string;
    return out;
  },
};

/**
 * A call's files with the project's lines (2026-12-01): each file the evidence names takes its diff, counts and what it was
 * compared against, unless the runtime's own record already holds that file's whole change; a file the call did not name
 * is added. A file whose lines could not be read keeps no lines, and says why (skipped, fromProject 'unseen').
 */
export function withProjectDiffs(edits: readonly FileEdit[] | undefined, raw: unknown): FileEdit[] {
  const out = [...(edits ?? [])];
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  for (const x of Array.isArray(raw) ? raw.map(obj).filter((v): v is Record<string, unknown> => !!v && !!str(v.path)) : []) {
    const base = (['seen', 'head', 'step-start', 'new', 'unseen'] as const).find((b) => b === x.base) ?? 'unseen';
    const skipped = (['binary', 'too-large', 'unreadable', 'gone'] as const).find((s) => s === x.skipped);
    const lines = typeof x.diff === 'string' ? unifiedLines(x.diff) : [];
    const known = typeof x.added === 'number' && typeof x.removed === 'number' && typeof x.diff === 'string';
    const at = out.findIndex((f) => norm(f.path) === norm(x.path as string) || norm(x.path as string).endsWith(`/${norm(f.path)}`) || norm(f.path).endsWith(`/${norm(x.path as string)}`));
    const had = at >= 0 ? out[at] : undefined;
    if (had && had.lines.length && !had.cut && had.added !== undefined) continue;
    const op = skipped === 'gone' ? 'delete' as const : base === 'new' ? 'add' as const : had?.op ?? 'update';
    const f: FileEdit = { path: had?.path ?? (x.path as string), lines, op, fromProject: base, ...(skipped ? { skipped } : {}), ...(x.cut === true ? { cut: true as const } : {}), ...(known ? { added: x.added as number, removed: x.removed as number } : {}) };
    if (at >= 0) out[at] = f; else out.push(f);
  }
  return out;
}

/**
 * What one event adds to its call's record (merged over what earlier events for the same call said). name: the call's
 * name as the step has it. Reads only the fields named in the module's comment, each runtime by its own reader.
 */
export function workOf(e: ManagedEvent, name: string, prev?: StepWork): StepWork {
  const d = (e.detail ?? {}) as Record<string, unknown>;
  const w: StepWork = { ...prev };
  const at = e.at ?? e.observedAt;
  if (at && !Number.isNaN(Date.parse(at))) { if (!w.startedAt || Date.parse(at) < Date.parse(w.startedAt)) w.startedAt = at; if (!w.endedAt || Date.parse(at) > Date.parse(w.endedAt)) w.endedAt = at; }
  if (e.kind === 'change') w.changeEvent = e.id;
  // lines the service read from the project for this call (server/agents/managed/project-evidence.ts): the same reading for
  // every runtime, used where the runtime's own record holds no lines (or only part of them)
  if (d.projectEvidence === true) { w.edits = withProjectDiffs(w.edits, d.projectDiffs); delete w.written; return w; }
  // what this runtime's event says about its call, by its own reader; a later event adds to what an earlier one said
  const runtime = recordRuntime(e);
  if (!w.runtime) w.runtime = runtime;
  const read = READERS[runtime](e, d, name, prev);
  for (const [k, v] of Object.entries(read)) if (v !== undefined) (w as Record<string, unknown>)[k] = v;
  if (read.edits && read.written === undefined) delete w.written;
  // reasoning
  if (str(d.type) === 'reasoning') {
    const parts = [d.summary, d.content].map((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()) : typeof v === 'string' && v.trim() ? [v] : []));
    const text = (parts[0]!.length ? parts[0]! : parts[1]!).join('\n\n').trim();
    if (text) w.thought = text;
  }
  const done = d.phase === 'completed' || d.phase === 'failed';
  // a plan call's arguments are its list: read as steps, never shown as raw argument lines
  if (isPlanTool(name) || isPlanReadTool(name)) {
    delete w.args;
    const steps = foldPlan(undefined, name, d.arguments ?? d.input);
    if (steps?.length) { w.planSteps = steps.length; w.planList = steps.map((s) => `${s.status === 'completed' ? 'Done' : s.status === 'in_progress' ? 'In progress' : 'To do'}: ${s.text}`).join('\n'); }
    // Claude Code's task tools change one task at a time: the task and what was done to it (shared/plan.ts taskCallWords)
    const task = taskCallParts(name, d.arguments ?? d.input);
    if (task) {
      if (task.id) w.planTaskId = task.id;
      if (task.subject) w.planTaskSubject = task.subject;
      if (task.state) w.planTaskState = task.state;
      // a TaskCreate's result names the id Claude Code gave the task ("Task #1 created successfully: …")
      const made = name === 'TaskCreate' && done && !d.error ? taskSubjectOf(e.text, task.subject) : undefined;
      if (made) { w.planTaskId = made.id; if (made.subject) w.planTaskSubject = made.subject; }
      const words = taskWords({ ...(w.planTaskId ? { id: w.planTaskId } : {}), ...(w.planTaskSubject ? { subject: w.planTaskSubject } : {}), ...(w.planTaskState ? { state: w.planTaskState } : {}) });
      if (words && name !== 'TaskCreate') w.planTask = words;
      else if (name === 'TaskCreate' && w.planTaskSubject) w.planTask = w.planTaskSubject;
    }
  }
  return w;
}

/** The kind of work a step is, for its icon and its label. */
export type WorkKind = 'read' | 'edit' | 'command' | 'search' | 'list' | 'fetch' | 'think' | 'question' | 'plan' | 'mcp' | 'other';

/** meta: a quiet figure after the chip, from the record only (a read's "3 lines", agy's "3 lines, 86 bytes"). */
export interface RowFacts { kind: WorkKind; label: string; chip?: { text: string; title: string; mono: boolean }; meta?: string }

const lastSegment = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) ?? p;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** How long a thought took, in words, only when both its ends were recorded. */
export function thoughtWords(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1000) return 'Thought for under a second';
  return `Thought for ${plural(Math.round(ms / 1000), 'second')}`;
}
const thoughtMs = (s: Step) => (s.done && s.work?.startedAt && s.work.endedAt ? Date.parse(s.work.endedAt) - Date.parse(s.work.startedAt) : undefined);

/**
 * A row's kind, its sentence label and its target chip (2026-12-01). kind/question words come from the caller (steps.ts
 * toolKind and stepLabel), so this stays the one place a row's words are decided:
 * - a command: its recorded description, else "Run"; the command in the chip;
 * - an edit or a write: "Write N lines" when a whole write's lines are all recorded, "Delete" for a deletion, else "Edit";
 * - a read: "Read image" for an image file, else "Read"; a listing "List"; a search "Search"; a fetch "Fetch";
 * - reasoning: "Thinking" while it runs, "Thought for N seconds" when both ends were recorded;
 * - a call through an MCP server, or one of the app's own tools, "<server> · <tool>" in words (mcpName) with its main
 *   argument in the chip, on every runtime alike;
 * - the app's own question tool its own words; anything else the runtime's description, else its tool name
 *   (a snake_case name in words, "Search tool").
 */
export function rowFacts(step: Step, base: { kind: 'read' | 'edit' | 'command' | 'search' | 'other' | 'think'; label: string; question: boolean }): RowFacts {
  const w = step.work ?? {}, target = w.target ?? (step.arg || undefined);
  const file = (p: string | undefined) => (p ? { text: lastSegment(p), title: p, mono: true } : undefined);
  const mono = (t: string | undefined) => (t ? { text: t.replace(/\s+/g, ' ').trim(), title: t, mono: true } : undefined);
  if (base.question) return { kind: 'question', label: base.label };
  // the agent's own plan tool, in words, with how many steps when the call wrote the whole list (slice 3)
  // Claude Code's task tools: "Added to the plan", "Updated the plan" or "Read the plan", with the task in the chip
  const task = taskCallWords(String(step.name), undefined);
  if (task) return { kind: 'plan', label: task.label, ...(w.planTask ? { chip: { text: w.planTask, title: w.planTask, mono: false } } : {}) };
  if (isPlanTool(String(step.name))) return { kind: 'plan', label: step.name.endsWith('wrap_up') ? 'Checked off the plan' : 'Updated the plan', ...(w.planSteps ? { chip: { text: plural(w.planSteps, 'step'), title: w.planList ?? '', mono: false } } : {}) };
  const lower = step.name.toLowerCase(), hint = step.hint?.toLowerCase();
  if (base.kind === 'think') {
    const first = w.thought?.split('\n').find((l) => l.trim())?.trim().replace(/^\*\*(.+)\*\*$/, '$1');
    return { kind: 'think', label: step.done ? thoughtWords(thoughtMs(step)) ?? 'Thinking' : 'Thinking', ...(first ? { chip: { text: first, title: w.thought!.replace(/\*\*|__|`/g, ''), mono: false } } : {}) };
  }
  const readMeta = w.readLines !== undefined ? plural(w.readLines, 'line') : w.readSize;
  // a skill the agent loaded (Hermes' skill_view): "Skill" and its name, never a blank "Read"
  if (w.skill) return { kind: 'read', label: 'Skill', chip: { text: w.skill, title: w.skill, mono: false } };
  if (w.action === 'read') return { kind: 'read', label: isImagePath(w.target) ? 'Read image' : 'Read', chip: file(w.target) ?? mono(step.arg), ...(readMeta ? { meta: readMeta } : {}) };
  if (w.action === 'search') return { kind: 'search', label: 'Search', chip: mono(w.target), ...(w.result ? { meta: w.result } : {}) };
  // a listing: its folder in the chip (a file search's pattern and result open below it)
  if (w.action === 'list') return { kind: 'list', label: 'List', chip: file(w.where ?? w.target) ?? mono(w.target), ...(w.result ? { meta: w.result } : {}) };
  if (w.mcp) { const chip = w.targetPath ? file(w.target) : mono(w.target); return { kind: 'mcp', label: w.mcp.label, ...(chip ? { chip } : {}) }; }
  switch (base.kind) {
    case 'command': return { kind: 'command', label: w.desc ?? 'Run', chip: mono(w.target ?? (step.type === 'commandExecution' ? step.name : step.arg) ?? undefined) };
    case 'edit': {
      const one = w.edits?.length === 1 ? w.edits[0] : undefined;
      const label = one?.op === 'delete' ? 'Delete' : w.written !== undefined ? `Write ${plural(w.written, 'line')}` : lower === 'write' || lower === 'write_file' || lower === 'write_to_file' ? 'Write' : 'Edit';
      const chip = w.edits && w.edits.length > 1 ? { text: `${w.edits.length} files`, title: w.edits.map((f) => f.path).join('\n'), mono: true } : file(one?.path ?? target);
      return { kind: 'edit', label, ...(chip ? { chip } : {}) };
    }
    case 'read': return { kind: 'read', label: isImagePath(target) ? 'Read image' : 'Read', ...(file(target) ? { chip: file(target)! } : {}), ...(readMeta ? { meta: readMeta } : {}) };
    case 'search': {
      if (['list', 'ls', 'list_dir', 'list_files'].includes(lower)) return { kind: 'list', label: 'List', ...(file(target) ? { chip: file(target)! } : {}) };
      if (['webfetch', 'fetch_page'].includes(lower) || hint === 'fetch') return { kind: 'fetch', label: w.desc ?? 'Fetch', ...(mono(target) ? { chip: mono(target)! } : {}) };
      return { kind: 'search', label: w.desc && hint ? w.desc : 'Search', ...(mono(target) ? { chip: mono(target)! } : {}), ...(w.result ? { meta: w.result } : {}) };
    }
    default: {
      // an ACP call without a kind this app reads keeps its title as its label; OpenCode's call of no stated kind "Used a
      // tool"; anything else its tool name, a snake_case one in words
      const chip = mono(target && target !== base.label ? target : undefined);
      // agy's call_mcp_tool whose event named no server and tool (none measured so) is still said as what it is
      const named = base.label === 'call_mcp_tool' ? 'Used an MCP tool' : /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(base.label) ? capital(words(base.label)) : base.label;
      return { kind: 'other', label: w.desc ?? w.plain ?? named, ...(chip ? { chip } : {}) };
    }
  }
}

export type DetailTone = DiffTone | 'out' | 'note' | 'bad';
export interface DetailLine { t: DetailTone; s: string }
/** What an open row shows: its lines (a few), how many more the record holds, and whether the lines are code. */
export interface RowDetail { lines: DetailLine[]; more: number; mono: boolean;
  /** Recorded reasoning text, drawn as the agent's replies are (ReplyMarkdown), never as its markup characters. */
  md?: string }
const DIFF_SHOWN = 8, OUT_SHOWN = 6, TEXT_SHOWN = 12, LINE_SHOWN = 400;

/**
 * What a row shows when it is opened, or undefined when the record holds nothing more than the row already says (then the
 * row does not open). An edit: its diff lines; a command: its output's last lines and its exit code; a read: its whole path,
 * its range, that it was an image; reasoning: its text; anything else: its other recorded arguments. A failed call also
 * shows the error it recorded.
 */
export function rowDetail(step: Step, facts: RowFacts): RowDetail | undefined {
  const w = step.work ?? {}, lines: DetailLine[] = [];
  let more = 0, mono = true;
  // a text's first lines, each at most LINE_SHOWN, and how many more it has
  const head = (text: string, shown: number, tone: DetailTone) => { const all = linesOf(text.replace(/\s+$/, '')); more += Math.max(0, all.length - shown); for (const x of all.slice(0, shown)) lines.push({ t: tone, s: x.length > LINE_SHOWN ? `${x.slice(0, LINE_SHOWN - 1)}…` : x }); };
  // a line longer than LINE_SHOWN (an MCP result is often one line of JSON) is shown as its start and an ellipsis
  const tail = (text: string, shown: number, tone: DetailTone) => { const all = linesOf(text.replace(/\s+$/, '')); more += Math.max(0, all.length - shown); for (const s of all.slice(-shown)) lines.push({ t: tone, s: s.length > LINE_SHOWN ? `${s.slice(0, LINE_SHOWN - 1)}…` : s }); };
  const cutNote = () => { if (w.outputCut) lines.push({ t: 'note', s: 'The AI tool cut this output short, so its end wasn’t kept.' }); else if (w.output && w.output.length >= RECORD_CUT) lines.push({ t: 'note', s: `Output cut at ${RECORD_CUT.toLocaleString('en')} characters by the record; its end was not kept.` }); };
  switch (facts.kind) {
    case 'plan':
      mono = false;
      for (const s of (w.planList ?? '').split('\n').filter(Boolean)) lines.push({ t: 'ctx', s });
      // a TaskUpdate whose task's subject is known: the subject, its number and the state it moved to (the chip says it short)
      if (step.name === 'TaskUpdate' && w.planTaskSubject) {
        lines.push({ t: 'ctx', s: w.planTaskSubject });
        if (w.planTaskId) lines.push({ t: 'note', s: `Task #${w.planTaskId}` });
        if (w.planTaskState) lines.push({ t: 'note', s: w.planTaskState === 'Removed' ? 'Removed from the plan' : `Moved to ${w.planTaskState}` });
      }
      if (step.failed && w.output) tail(w.output, OUT_SHOWN, 'bad');
      break;
    case 'think':
      mono = false;
      if (w.thought) return { lines: [], more: 0, mono: false, md: w.thought };
      break;
    case 'edit': {
      const files = w.edits ?? [];
      let room = DIFF_SHOWN;
      for (const f of files) {
        if (files.length > 1) lines.push({ t: 'note', s: f.path });
        const shown = f.lines.filter((l) => l.t !== 'ctx' || f.lines.length <= DIFF_SHOWN).slice(0, Math.max(0, room));
        lines.push(...shown); room -= shown.length;
        more += f.lines.filter((l) => l.t !== 'ctx' || f.lines.length <= DIFF_SHOWN).length - shown.length;
        // lines the service read from the project (withProjectDiffs): said so, and why none when none could be read
        if (f.fromProject) lines.push({ t: 'note', s: projectWords(f, w.runtime) });
        else if (f.cut) lines.push({ t: 'note', s: `The record keeps only the first ${RECORD_CUT.toLocaleString('en')} characters of this change.` });
      }
      if (step.failed && w.output) tail(w.output, OUT_SHOWN, 'bad');
      break;
    }
    case 'command':
      if (w.output) { tail(w.output, OUT_SHOWN, step.failed ? 'bad' : 'out'); cutNote(); }
      if (w.exit !== undefined) lines.push({ t: w.exit === 0 ? 'note' : 'bad', s: `Exit code ${w.exit}` });
      if (facts.label !== 'Run' && w.target && w.target.length > 60 && !lines.length) lines.push({ t: 'ctx', s: w.target });
      break;
    case 'mcp':
      // an MCP call: its main argument whole when the chip shortened it, its other arguments, and the result it returned
      if (w.target && facts.chip && w.target.replace(/\s+/g, ' ').trim() !== facts.chip.text) lines.push({ t: 'ctx', s: w.target });
      for (const a of w.args ?? []) lines.push({ t: 'ctx', s: a });
      if (w.output) { tail(w.output, OUT_SHOWN, step.failed ? 'bad' : 'out'); cutNote(); }
      break;
    case 'read': case 'list': {
      const p = w.skill ? undefined : facts.kind === 'list' ? w.where ?? w.target ?? step.arg : w.target ?? step.arg;
      if (p && facts.chip && p !== facts.chip.text) lines.push({ t: 'ctx', s: p });
      if (w.range) lines.push({ t: 'note', s: w.range });
      if (w.readSize && !facts.meta) lines.push({ t: 'note', s: w.readSize });
      if (facts.label === 'Read image') lines.push({ t: 'note', s: 'An image file' });
      // the file's text as the record holds it, its first lines (2026-12-01: Grok's and Hermes' reads hold it)
      if (w.readText && !step.failed) { mono = true; head(w.readText, TEXT_SHOWN, 'ctx'); }
      // a file search: its pattern and the files it found
      if (facts.kind === 'list' && w.target && w.target !== p && !w.skill) lines.push({ t: 'note', s: `Files matching ${w.target}` });
      if (facts.kind === 'list' && w.matches) head(w.matches, OUT_SHOWN, 'out');
      // a skill: what its record says it loaded
      if (w.skill && w.output && !step.failed) { mono = false; head(w.output.replace(/\*\*|`/g, ''), 4, 'out'); }
      if (step.failed && w.output) tail(w.output, OUT_SHOWN, 'bad');
      break;
    }
    case 'search': {
      // a search: where it looked, what it found (in the runtime's words) and the matching lines it recorded
      if (w.target && facts.chip && w.target.replace(/\s+/g, ' ').trim() !== facts.chip.text) lines.push({ t: 'ctx', s: w.target });
      if (w.where) lines.push({ t: 'note', s: `In ${w.where}` });
      for (const a of w.args ?? []) lines.push({ t: 'ctx', s: a });
      if (step.failed && w.output) tail(w.output, OUT_SHOWN, 'bad');
      else if (w.matches ?? w.output) head((w.matches ?? w.output)!, OUT_SHOWN, 'out');
      if (w.result && !facts.meta) lines.push({ t: 'note', s: w.result });
      break;
    }
    default: {
      if (w.target && facts.chip && w.target.replace(/\s+/g, ' ').trim() !== facts.chip.text) lines.push({ t: 'ctx', s: w.target });
      for (const a of w.args ?? []) lines.push({ t: 'ctx', s: a });
      if (step.failed && w.output) tail(w.output, OUT_SHOWN, 'bad');
      else if (w.output && facts.kind !== 'question' && facts.kind !== 'fetch') tail(w.output, 3, 'out');
    }
  }
  return lines.length ? { lines, more, mono } : undefined;
}

/** Who recorded a call, in the row's words. */
const RECORDER: Record<RecordRuntime, string> = { claude: 'Claude Code', codex: 'Codex', strata: 'Local · Strata', acp: 'The runtime', opencode: 'OpenCode', agy: 'agy' };
export const recorderWords = (r: RecordRuntime | undefined): string => (r ? RECORDER[r] : 'The AI tool');
/** What an edit's project lines are (withProjectDiffs), in the row's words. */
export function projectWords(f: Pick<FileEdit, 'fromProject' | 'skipped' | 'cut'>, runtime?: RecordRuntime): string {
  const who = recorderWords(runtime) === 'The AI tool' ? 'the AI tool’s' : `${recorderWords(runtime)}’s`;
  if (f.skipped === 'binary') return `A binary file: ${who} record holds no lines, and none are shown.`;
  if (f.skipped === 'too-large') return `Too large to read here: ${who} record holds no lines, and none are shown.`;
  if (f.skipped === 'unreadable') return `It could not be read from the project, and ${who} record holds no lines.`;
  if (f.fromProject === 'unseen') return 'A new or unseen file: there is no earlier text of it to compare with, so no lines are shown.';
  const base = f.fromProject === 'head' ? 'its last commit' : f.fromProject === 'seen' ? 'the text this reply last saw' : f.fromProject === 'step-start' ? 'the file as the step began' : 'nothing (a new file)';
  return `Read from the project after this step and compared with ${base}; ${who} record holds no lines.${f.skipped === 'gone' ? ' The file is gone now.' : ''}${f.cut ? ' Only the first part of the change is kept.' : ''}`;
}

/** One chip for a file the run changed: its name, its counts when every change to it recorded them, and its diff lines. */
export interface FileChip { path: string; name: string; added?: number; removed?: number; lines: DiffLine[]; cut: boolean; event?: string; edits: number; op?: FileEdit['op'] }

/**
 * The files some steps changed, in the order first changed (runs: one run's steps, or every run's), from the calls that
 * completed without failing: the counts by the one rule (sumChanges), so a whole-file write gives an added count and no
 * removed one; the diff lines kept up to 400 per file; the kind of the latest change to it; how many edits the counts sum.
 */
export function runFiles(steps: readonly Step[]): FileChip[] {
  const out = new Map<string, Omit<FileChip, 'added' | 'removed' | 'edits'> & { changes: ChangeCount[] }>();
  for (const s of steps) {
    if (!s.done || s.failed || !s.work?.edits) continue;
    for (const f of s.work.edits) {
      const key = f.path.replace(/\\/g, '/').toLowerCase();
      const c = out.get(key) ?? { path: f.path, name: lastSegment(f.path), lines: [], cut: false, changes: [] };
      c.changes.push({ completed: true, ...(f.added !== undefined ? { added: f.added } : {}), ...(f.removed !== undefined ? { removed: f.removed } : {}) });
      c.lines = [...c.lines, ...f.lines].slice(0, 400); c.cut ||= !!f.cut;
      if (f.op) c.op = f.op;
      if (s.work.changeEvent) c.event = s.work.changeEvent;
      out.set(key, c);
    }
  }
  return [...out.values()].map(({ changes, ...c }) => ({ ...c, ...sumChanges(changes) }));
}

/**
 * The fold line's words once a run has settled: "N tool calls", ", M messages" when the run holds the agent's notes between
 * its calls, a run of reasoning alone as its thought; failures are said apart by the caller.
 */
export function foldWords(steps: readonly Step[], notes: number, isThink: (s: Step) => boolean): string {
  const calls = steps.filter((s) => !isThink(s)).length, thinks = steps.length - calls;
  const parts: string[] = [];
  if (calls) parts.push(plural(calls, 'tool call'));
  else if (thinks) parts.push(thinks === 1 ? thoughtWords(thoughtMs(steps.find(isThink)!)) ?? 'Thinking' : plural(thinks, 'thought'));
  if (notes) parts.push(plural(notes, 'message'));
  return parts.join(', ') || plural(0, 'tool call');
}

/**
 * The agent's notes between its tool calls folded into the run (2026-12-01, as Beautiful UI's harness folds "4 tool calls,
 * 2 messages"): a text row of a turn that sits between two runs of the same turn becomes a note of the run before it, and
 * the run after it joins that run, so one turn's work is one fold and the reply after its last call stays outside. A note
 * keeps its text and key; the run keeps its first key, so it is not drawn again as it grows. Text before the first call
 * and after the last stays where it is, as do the person's messages, components and pictures (each ends the joining).
 */
export function foldRuns(rows: readonly Row[]): Row[] {
  const out: Row[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!, prev = out.at(-1), next = rows[i + 1];
    if (!('steps' in r) && r.kind === 'text' && r.actionId && prev && 'steps' in prev && prev.actionId === r.actionId && next && 'steps' in next && next.actionId === r.actionId) {
      const notes = [...(prev.notes ?? []), { key: r.key, text: r.text, at: prev.steps.length }, ...(next.notes ?? []).map((n) => ({ ...n, at: n.at + prev.steps.length }))];
      out[out.length - 1] = joinRuns(prev, next, notes);
      i++;
      continue;
    }
    out.push(r);
  }
  return out;
}
function joinRuns(a: StepRow, b: StepRun, notes: NonNullable<StepRun['notes']>): StepRow {
  const t = (x?: string) => (x ? Date.parse(x) : NaN);
  const startedAt = [a.startedAt, b.startedAt].filter((x) => !Number.isNaN(t(x))).sort((x, y) => t(x) - t(y))[0];
  const endedAt = [a.endedAt, b.endedAt].filter((x) => !Number.isNaN(t(x))).sort((x, y) => t(y) - t(x))[0];
  return { ...a, steps: [...a.steps, ...b.steps], notes, ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}) };
}
