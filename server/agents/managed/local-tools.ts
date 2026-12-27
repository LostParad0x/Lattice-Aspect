import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { isInside } from '../../lib/paths.js';
import { canonicalInRoots, canonicalManagedPath } from './path-policy.js';
import { directNote, type VaultNoteWriter } from '../../vault/direct-writes.js';

/**
 * The Local runtime's tools (WP11, 2026-11-04, docs/LOCAL-MODELS.md). The model only proposes a call; Agentic OS runs it
 * here, and every path goes through canonicalManagedPath (the check Claude's Project Restricted tools use): inside the
 * work folder, no links or junctions out of it, no hard links, never a secret-looking name, and never .git or another
 * settings folder unless the agent runs Trusted in Standard Local (LocalToolContext.open, 2026-11-12). These tools are
 * no shell and reach no network (its command and fetch tools are local-extras.ts). Writes exist only for its Edit role's tools (a role that writes, policy 'workspace', or Trusted in Standard
 * Local in any role since 2026-11-12: local.ts strataWrites).
 *
 * Approved locations (2026-11-10, the owner: "the agents can then view my local files when Directed"): an absolute path
 * inside one of the agent's approved folders (or a send's attachment folder) is checked the same way against that folder
 * (canonicalInRoots, as Claude's Project Restricted tools check theirs): reads in any of them, writes only in the writable
 * ones of a role that writes. An agent with none has exactly the folder-only check it had.
 *
 * Notes of the vault (the owner, 2026-11-10; contract.ts vaultWrite, given only while the trust model lets this agent change
 * them directly): write_file and edit_file on an absolute path inside the vault folder go through the vault's one write
 * (VaultNoteWriter), which keeps the version it replaces and lists the change for the owner at once; only notes, never a
 * dot-folder or a credential-like name. Reading the vault stays with the vault tools, as before.
 */

export const LOCAL_READ_TOOLS = ['list_files', 'read_file', 'search_files'] as const;
export const LOCAL_WRITE_TOOLS = ['write_file', 'edit_file'] as const;
export const LOCAL_EDIT_GUIDANCE = 'Read a file before editing. Preserve all text and spacing outside the requested change. Read the result back and compare it with the request before reporting success.';
export type LocalToolName = typeof LOCAL_READ_TOOLS[number] | typeof LOCAL_WRITE_TOOLS[number];
const ALL = new Set<string>([...LOCAL_READ_TOOLS, ...LOCAL_WRITE_TOOLS]);
export const isLocalTool = (name: string): name is LocalToolName => ALL.has(name);
export const isWriteTool = (name: string) => (LOCAL_WRITE_TOOLS as readonly string[]).includes(name);

/** Bounds: what one call may read, list, search or write, so one call cannot fill the model's window or the disk. Agentic
 * OS's own; the model's window is fitted separately, request by request (local-context.ts). */
const MAX_READ = 256 * 1024, MAX_WRITE = 2 * 1024 * 1024, MAX_LIST = 400, MAX_HITS = 200, MAX_SCAN = 4000, MAX_SCAN_BYTES = 1024 * 1024;
export const MAX_RESULT = 120_000;
/**
 * search_files matches each file's lines inside node:vm with a time limit (review of upgrade plan 4.5, 2026-11-11): the
 * pattern is the model's, and one that backtracks without end on a long line (such as (a+)+b) would otherwise hold the
 * service's one thread, and with it the whole app, for as long as it runs. vm's timeout interrupts a regular expression in
 * the middle of its backtracking and leaves the thread usable (measured that day with Node 26). Agentic OS's own guard
 * against a hang, not a limit on the search: a whole search may spend this long matching, in all, which an ordinary
 * pattern over MAX_SCAN files of MAX_SCAN_BYTES does not come near.
 */
export const MATCH_GUARD_MS = 5_000;
const MATCHER = new vm.Script('(() => { const out = []; for (let i = 0; i < lines.length && out.length < room; i++) if (re.test(lines[i])) out.push(i); return out; })()');
const SKIP = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist', 'build', '.next', 'target']);

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });
const FOLDER_ONLY = { path: { type: 'string', description: 'A path relative to the work folder.' } };
const WITH_FOLDERS = { path: { type: 'string', description: 'A path relative to the work folder, or an absolute path inside one of the approved folders named in your instructions.' } };

/** OpenAI tool definitions for the turn: the read tools always, the write tools only when it may write. folders: it has
 * approved folders beyond its own (their paths are absolute); without them the definitions are exactly as before. */
export function localToolSpecs(write: boolean, folders = false): unknown[] {
  const P = folders ? WITH_FOLDERS : FOLDER_ONLY;
  return [
    fn('list_files', 'List files and folders under a folder of the project (default: its root), up to three levels deep.', { path: { ...P.path, description: 'A folder relative to the work folder; "." for its root.' }, depth: { type: 'integer', minimum: 1, maximum: 3 } }, []),
    fn('read_file', (write ? 'Read exact project text. Set plain=false for display line numbers.' : 'Read numbered project text. Set plain=true for exact text.') + ' Use offset (first line, from 1) and limit (lines) for ranges.', { ...P, plain: { type: 'boolean', description: 'Return the text alone, without display numbers.', default: write }, offset: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1, maximum: 4000 } }, ['path']),
    fn('search_files', 'Search the project\'s text files for a regular expression (JavaScript syntax). Returns file:line: text for each match.', { pattern: { type: 'string' }, path: { ...P.path, description: 'A folder or file to search in; the whole project by default.' }, ignore_case: { type: 'boolean' } }, ['pattern']),
    ...(write ? [
      fn('write_file', 'Create a file or replace its whole content. Copy text exactly, without adding or removing line endings. Folders are created as needed.', { ...P, content: { type: 'string' } }, ['path', 'content']),
      fn('edit_file', 'Replace old_text in full with new_text. Include every part of the matched text you want to keep in new_text. Match the exact text from read_file once unless replace_all is true.', { ...P, old_text: { type: 'string' }, new_text: { type: 'string' }, replace_all: { type: 'boolean' } }, ['path', 'old_text', 'new_text']),
    ] : []),
  ];
}

/** reads: folders it may read beyond its own (approved locations of both kinds, attachment folders); writes: approved
 * writable folders, used only when write is true. open: the agent runs Trusted in Standard Local (shared/access.ts
 * runsTrusted; review of the every-tool package, 2026-11-12), so its file tools reach its projects' settings folders such as
 * .git and .claude, as Claude's and Grok's and Hermes' answers do for such an agent (path-policy.ts settingsFolderRefused):
 * its run_command reaches them anyway. Still refused at every level: credential-like names and .ssh anywhere, the home
 * folder's own credential stores, hard links and the protected roots. matchGuardMs: tests only (MATCH_GUARD_MS otherwise). */
export interface AsyncVaultNoteWriter {
  root: string;
  check(rel: string): ReturnType<VaultNoteWriter['check']> | Promise<ReturnType<VaultNoteWriter['check']>>;
  read(rel: string): ReturnType<VaultNoteWriter['read']> | Promise<ReturnType<VaultNoteWriter['read']>>;
  write(rel: string, text: string, beforeHash: string | null): ReturnType<VaultNoteWriter['write']> | Promise<ReturnType<VaultNoteWriter['write']>>;
}

export interface LocalToolContext { root: string; write: boolean; open?: boolean; protectedRoots?: readonly string[]; reads?: readonly string[]; writes?: readonly string[]; vault?: VaultNoteWriter; matchGuardMs?: number }
export interface AsyncLocalToolContext extends Omit<LocalToolContext, 'vault'> { vault?: VaultNoteWriter | AsyncVaultNoteWriter }
export interface LocalToolResult { ok: boolean; text: string; changed?: string }

const fail = (text: string): LocalToolResult => ({ ok: false, text });
/** How a path is shown to the model: relative inside its folder (as always), absolute in an approved folder. */
const rel = (root: string, p: string) => isInside(root, p) ? path.relative(root, p).split(path.sep).join('/') || '.' : p;
/** The folders a call may reach: its own first, then the approved ones (for a write, the writable ones of a role that
 * writes; for a read, all of them). */
const rootsOf = (ctx: LocalToolContext, write: boolean): string[] => [ctx.root, ...(write ? (ctx.write ? ctx.writes ?? [] : []) : [...ctx.writes ?? [], ...ctx.reads ?? []])];

/** Parses a call's JSON arguments: an object, or a refusal the model can read. */
export function toolArgs(raw: string): Record<string, unknown> | string {
  if (!raw.trim()) return {};
  try { const v = JSON.parse(raw) as unknown; return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : 'The arguments must be a JSON object.'; }
  catch { return 'The arguments are not valid JSON.'; }
}

/** Where a call's path resolves, or why it cannot be used. write: the path is for a write tool (its folder and the
 * writable approved folders only). */
export function resolveToolPath(ctx: LocalToolContext, raw: unknown, fallback?: string, write = false): string | undefined {
  const value = raw === undefined || raw === '' ? fallback : raw;
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/^\.\/+/, '') || '.';
  const open = ctx.open === true;
  if (cleaned === '.' || cleaned === '/') return canonicalManagedPath(ctx.root, '.', ctx.protectedRoots, open) ?? undefined;
  const roots = rootsOf(ctx, write);
  // no approved folders: exactly the folder-only check of before
  return roots.length === 1 ? canonicalManagedPath(ctx.root, cleaned, ctx.protectedRoots, open) : canonicalInRoots(roots, cleaned, ctx.protectedRoots, open);
}

const outside = (p: unknown, ctx?: LocalToolContext, write = false) => {
  const more = ctx && rootsOf(ctx, write).length > 1 ? ` or one of its approved folders${write ? ' it may write' : ''}` : '';
  const readOnly = ctx && write && resolveToolPath(ctx, p) ? ' That folder is read only for this agent.' : '';
  const closed = ctx?.open ? 'not a credential folder or a secret-looking name' : 'not .git or another settings folder (open to a Trusted agent), or a secret-looking name';
  return fail(`"${String(p).slice(0, 200)}" is not a path this agent can use: it must be inside its work folder${more} (no links out of it, ${closed}).${readOnly}`);
};

function* walk(dir: string, depth: number, maxDepth: number, closed: readonly string[]): Generator<{ full: string; dir: boolean; depth: number }> {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (closed.some(root => isInside(root, full))) continue;
    if (e.isDirectory()) { if (SKIP.has(e.name)) continue; yield { full, dir: true, depth }; if (depth < maxDepth) yield* walk(full, depth + 1, maxDepth, closed); }
    else if (e.isFile()) yield { full, dir: false, depth };
  }
}

function readText(file: string, max: number): string | undefined {
  const st = fs.statSync(file);
  if (!st.isFile()) return undefined;
  const fd = fs.openSync(file, 'r');
  try { const buf = Buffer.alloc(Math.min(st.size, max)); fs.readSync(fd, buf, 0, buf.length, 0); if (buf.includes(0)) return undefined; return buf.toString('utf8'); }
  finally { fs.closeSync(fd); }
}

/** Runs one call. Never throws: a refusal or an error comes back as a failed result the model reads. */
export function runLocalTool(ctx: LocalToolContext, name: string, args: Record<string, unknown>): LocalToolResult {
  try {
    if (!isLocalTool(name)) return fail(`There is no tool named "${name.slice(0, 80)}". The tools are: ${[...LOCAL_READ_TOOLS, ...(ctx.write ? LOCAL_WRITE_TOOLS : [])].join(', ')}.`);
    if (isWriteTool(name) && !ctx.write) return fail('This agent reviews only: it cannot write files.');
    if (name === 'list_files') {
      const dir = resolveToolPath(ctx, args.path, '.'); if (!dir) return outside(args.path, ctx);
      if (!fs.statSync(dir).isDirectory()) return fail(`${rel(ctx.root, dir)} is not a folder.`);
      const depth = Math.max(1, Math.min(3, Number(args.depth) || 2)), lines: string[] = [];
      for (const e of walk(dir, 1, depth, ctx.protectedRoots ?? [])) { if (lines.length >= MAX_LIST) { lines.push(`… (more than ${MAX_LIST} entries; list a subfolder)`); break; } lines.push(`${rel(ctx.root, e.full)}${e.dir ? '/' : ''}`); }
      return { ok: true, text: lines.length ? lines.join('\n') : '(empty folder)' };
    }
    if (name === 'read_file') {
      const file = resolveToolPath(ctx, args.path); if (!file) return outside(args.path, ctx);
      if (!fs.existsSync(file)) return fail(`${rel(ctx.root, file)} does not exist.`);
      const text = readText(file, 8 * MAX_READ); if (text === undefined) return fail(`${rel(ctx.root, file)} is not a text file.`);
      const offset = Math.max(1, Number(args.offset) || 1), limit = Math.max(1, Math.min(4000, Number(args.limit) || 2000));
      if (args.plain === true || (ctx.write && args.plain === undefined)) {
        // Keep the source line endings, including any final newline. Never mix a
        // truncation notice into what a model may take to be literal file content.
        if (fs.statSync(file).size > 8 * MAX_READ) return fail('This file is too large for an exact text read.');
        const lines = text.split(/(?<=\n)/);
        if (args.limit === undefined && lines.length - offset + 1 > limit) return fail('Request a smaller range with offset and limit for an exact text read.');
        const part = lines.slice(offset - 1, offset - 1 + limit).join('');
        return part.length > MAX_RESULT ? fail('Request a smaller range for an exact text read.') : { ok: true, text: part };
      }
      const all = text.split(/\r?\n/);
      let out = all.slice(offset - 1, offset - 1 + limit).map((l, i) => `${offset + i}\t${l}`).join('\n');
      if (out.length > MAX_READ) out = out.slice(0, MAX_READ) + '\n… (cut at 256 KB; read a smaller range)';
      const more = offset - 1 + limit < all.length ? `\n… (${all.length} lines in all; continue with offset ${offset + limit})` : '';
      return { ok: true, text: (out || '(empty file)') + more };
    }
    if (name === 'search_files') {
      if (typeof args.pattern !== 'string' || !args.pattern || args.pattern.length > 500) return fail('pattern must be a regular expression of at most 500 characters.');
      let re: RegExp; try { re = new RegExp(args.pattern, args.ignore_case ? 'i' : ''); } catch { return fail('pattern is not a valid regular expression.'); }
      const start = resolveToolPath(ctx, args.path, '.'); if (!start) return outside(args.path, ctx);
      const files = fs.statSync(start).isDirectory() ? [...walk(start, 1, 12, ctx.protectedRoots ?? [])].filter(e => !e.dir).map(e => e.full) : [start];
      const hits: string[] = []; let scanned = 0, spent = 0;
      const guardMs = ctx.matchGuardMs ?? MATCH_GUARD_MS, sandbox = vm.createContext({ re, lines: [] as string[], room: 0 });
      for (const f of files) {
        if (++scanned > MAX_SCAN) { hits.push(`… (stopped after ${MAX_SCAN} files; search a subfolder)`); break; }
        // each file found by the walk is checked again before it is opened
        if (!resolveToolPath(ctx, rel(ctx.root, f))) continue;
        let text: string | undefined; try { text = readText(f, MAX_SCAN_BYTES); } catch { continue; }
        if (text === undefined) continue;
        const lines = text.split(/\r?\n/);
        sandbox.lines = lines; sandbox.room = MAX_HITS - hits.length;
        const began = Date.now();
        let found: number[];
        try { found = MATCHER.runInContext(sandbox, { timeout: Math.max(1, guardMs - spent) }) as number[]; }
        catch (error) {
          if ((error as { code?: unknown }).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error;
          const secs = Math.round(guardMs / 100) / 10;
          return fail(`Lattice Aspect stopped this search after ${secs} second${secs === 1 ? '' : 's'} of matching, in ${rel(ctx.root, f)}: the pattern backtracks without end on its lines (Lattice Aspect's own guard, so one pattern cannot hold up the app; not a limit of the files). Use a simpler pattern, without a repeated group inside a repeated group such as (a+)+.${hits.length ? ` Matches before it stopped:\n${hits.join('\n')}` : ''}`);
        }
        spent += Date.now() - began;
        for (const i of found) hits.push(`${rel(ctx.root, f)}:${i + 1}: ${lines[i]!.slice(0, 300)}`);
        if (hits.length >= MAX_HITS) { hits.push(`… (first ${MAX_HITS} matches)`); break; }
      }
      return { ok: true, text: hits.length ? hits.join('\n') : 'No matches.' };
    }
    const note = vaultNoteOf(ctx, args.path);
    if (note !== undefined) return writeVaultNote(ctx.vault!, name, note, args);
    const file = resolveToolPath(ctx, args.path, undefined, true); if (!file) return outside(args.path, ctx, true);
    if (fs.existsSync(file) && !fs.statSync(file).isFile()) return fail(`${rel(ctx.root, file)} is not a file.`);
    if (name === 'write_file') {
      if (typeof args.content !== 'string') return fail('content must be text.');
      if (Buffer.byteLength(args.content) > MAX_WRITE) return fail('content is larger than 2 MB.');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // the folder chain may have changed while it was made: checked again before the write
      if (resolveToolPath(ctx, args.path, undefined, true) !== file) return outside(args.path, ctx, true);
      const existed = fs.existsSync(file);
      fs.writeFileSync(file, args.content, 'utf8');
      return { ok: true, text: `${existed ? 'Replaced' : 'Created'} ${rel(ctx.root, file)} (${Buffer.byteLength(args.content)} bytes).`, changed: rel(ctx.root, file) };
    }
    // edit_file
    if (typeof args.old_text !== 'string' || !args.old_text || typeof args.new_text !== 'string') return fail('old_text (not empty) and new_text must be text.');
    if (!fs.existsSync(file)) return fail(`${rel(ctx.root, file)} does not exist; use write_file to create it.`);
    const text = readText(file, MAX_WRITE); if (text === undefined) return fail(`${rel(ctx.root, file)} is not a text file of at most 2 MB.`);
    const count = text.split(args.old_text).length - 1;
    if (!count) return fail(`old_text was not found in ${rel(ctx.root, file)}. Read it again using read_file with plain=true. Use the exact text without display numbers and check spaces and line endings.`);
    if (count > 1 && args.replace_all !== true) return fail(`old_text occurs ${count} times in ${rel(ctx.root, file)}; give more context or set replace_all.`);
    const next = args.replace_all === true ? text.split(args.old_text).join(args.new_text) : text.replace(args.old_text, () => args.new_text as string);
    fs.writeFileSync(file, next, 'utf8');
    return { ok: true, text: `Edited ${rel(ctx.root, file)} (${count} replacement${count > 1 ? 's' : ''}).`, changed: rel(ctx.root, file) };
  } catch (error) {
    return fail(`The tool failed: ${String((error as Error).message).slice(0, 300)}`);
  }
}

/** The vault-relative path of a write tool's absolute path inside the vault folder this agent may change, or undefined. */
function vaultNoteOf(ctx: AsyncLocalToolContext, raw: unknown): string | undefined {
  if (!ctx.vault || !ctx.write || typeof raw !== 'string' || !path.isAbsolute(raw)) return undefined;
  const roots = [ctx.vault.root]; try { roots.push(fs.realpathSync.native(ctx.vault.root)); } catch { /* the stated spelling */ }
  const at = path.resolve(raw), root = roots.find(r => isInside(r, at));
  return root ? path.relative(root, at).split(path.sep).join('/') : undefined;
}

/** Async sibling of `runLocalTool` supporting IPC-proxied `AsyncVaultNoteWriter` in `lattice-runtime-host`. */
export async function runLocalToolAsync(ctx: AsyncLocalToolContext, name: string, args: Record<string, unknown>): Promise<LocalToolResult> {
  try {
    if (isWriteTool(name) && ctx.write) {
      const note = vaultNoteOf(ctx, args.path);
      if (note !== undefined) return await writeVaultNoteAsync(ctx.vault!, name, note, args);
    }
    return runLocalTool({ ...ctx, vault: undefined }, name, args);
  } catch (error) {
    return fail(`The tool failed: ${String((error as Error).message).slice(0, 300)}`);
  }
}

async function writeVaultNoteAsync(vault: VaultNoteWriter | AsyncVaultNoteWriter, name: string, asked: string, args: Record<string, unknown>): Promise<LocalToolResult> {
  if (!asked || !directNote(asked)) return fail(`${asked || 'The vault folder'} is not a note you may change: only .md, .markdown and .txt files, never .obsidian, .git, .trash, a dot-folder or a file that looks like it holds credentials.`);
  const checked = await vault.check(asked);
  if (!checked.ok) return fail(`${asked} was not changed: ${checked.message}`);
  const rel = checked.rel, shown = path.join(vault.root, ...rel.split('/'));
  const current = await vault.read(rel);
  let next: string, count = 0;
  if (name === 'write_file') {
    if (typeof args.content !== 'string') return fail('content must be text.');
    if (Buffer.byteLength(args.content) > MAX_WRITE) return fail('content is larger than 2 MB.');
    next = args.content;
  } else {
    if (typeof args.old_text !== 'string' || !args.old_text || typeof args.new_text !== 'string') return fail('old_text (not empty) and new_text must be text.');
    if (!current) return fail(`${shown} does not exist; use write_file to create it.`);
    count = current.text.split(args.old_text).length - 1;
    if (!count) return fail(`old_text was not found in ${shown}.`);
    if (count > 1 && args.replace_all !== true) return fail(`old_text occurs ${count} times in ${shown}; give more context or set replace_all.`);
    next = args.replace_all === true ? current.text.split(args.old_text).join(args.new_text) : current.text.replace(args.old_text, () => args.new_text as string);
  }
  const r = await vault.write(rel, next, current?.hash ?? null);
  if (!r.ok) return fail(`${shown} was not changed: ${r.message}`);
  const what = name === 'edit_file' ? `Edited ${shown} (${count} replacement${count > 1 ? 's' : ''})` : `${r.created ? 'Created' : 'Replaced'} ${shown} (${Buffer.byteLength(next)} bytes)`;
  return { ok: true, text: `${what}. The version it replaced is kept, and the change is listed for the owner, who can undo it.`, changed: shown };
}

/** write_file or edit_file on a note of the vault, through its one write (the version kept, the change listed at once). */
function writeVaultNote(vault: VaultNoteWriter, name: string, asked: string, args: Record<string, unknown>): LocalToolResult {
  if (!asked || !directNote(asked)) return fail(`${asked || 'The vault folder'} is not a note you may change: only .md, .markdown and .txt files, never .obsidian, .git, .trash, a dot-folder or a file that looks like it holds credentials.`);
  // the writer's whole name rules and the write's own decision before anything of the note is read (review of another
  // branch, 2026-11-10): an edit's answer ("old_text occurs 3 times") must say nothing of a file the write would refuse
  const checked = vault.check(asked);
  if (!checked.ok) return fail(`${asked} was not changed: ${checked.message}`);
  const rel = checked.rel, shown = path.join(vault.root, ...rel.split('/'));
  const current = vault.read(rel);
  let next: string, count = 0;
  if (name === 'write_file') {
    if (typeof args.content !== 'string') return fail('content must be text.');
    if (Buffer.byteLength(args.content) > MAX_WRITE) return fail('content is larger than 2 MB.');
    next = args.content;
  } else {
    if (typeof args.old_text !== 'string' || !args.old_text || typeof args.new_text !== 'string') return fail('old_text (not empty) and new_text must be text.');
    if (!current) return fail(`${shown} does not exist; use write_file to create it.`);
    count = current.text.split(args.old_text).length - 1;
    if (!count) return fail(`old_text was not found in ${shown}.`);
    if (count > 1 && args.replace_all !== true) return fail(`old_text occurs ${count} times in ${shown}; give more context or set replace_all.`);
    next = args.replace_all === true ? current.text.split(args.old_text).join(args.new_text) : current.text.replace(args.old_text, () => args.new_text as string);
  }
  const r = vault.write(rel, next, current?.hash ?? null);
  if (!r.ok) return fail(`${shown} was not changed: ${r.message}`);
  const what = name === 'edit_file' ? `Edited ${shown} (${count} replacement${count > 1 ? 's' : ''})` : `${r.created ? 'Created' : 'Replaced'} ${shown} (${Buffer.byteLength(next)} bytes)`;
  return { ok: true, text: `${what}. The version it replaced is kept, and the change is listed for the owner, who can undo it.`, changed: shown };
}

/** A tool result as it is kept in the conversation: bounded by Agentic OS (its own limit for one result, not the model's),
 * the cut said with how to read a part instead. */
export const boundedResult = (text: string) => (text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n… (Lattice Aspect cut this result at ${MAX_RESULT.toLocaleString('en-US')} of ${text.length.toLocaleString('en-US')} characters, its own limit for one tool result; read a smaller part, for example read_file with offset and limit, or search a subfolder)` : text);
