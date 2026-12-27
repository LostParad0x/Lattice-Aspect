import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod/v4';
import type { Project } from '../../shared/types.js';
import { FILE_LIMITS, MEDIA_TYPES, decodeText, detectEol, type DirEntry, type FileRoot } from '../files/service.js';
import { SAFE_ID_RE } from '../lib/paths.js';
import { sha256Buffer } from '../lib/hash.js';
import { NO_EFFECTS, ToolError, defineTool, type ToolContext, type ToolSpec } from './registry.js';
import { gitRead, operationIn, parseStatusV2 } from './git.js';

const GIT_UNAVAILABLE = 'Git is unavailable. Check that the selected git.exe is still installed, or choose Browse for Git in Setup.';

/**
 * The read-only project tools (2026-10-24): git.status, files.list and files.read. Each names a registered project by
 * its id, never an absolute path, and reaches its folder through the Explorer's own scoped file service (FileService:
 * the project root as the Explorer shows it, links and junctions resolved, app data, .git internals and credentials-like
 * files refused). Results carry paths relative to the project only. An unknown, archived, rootless or out-of-scope
 * project gets one and the same answer, so a scoped caller cannot learn which project ids exist.
 */

/** What the tools need of FileService (the service itself satisfies it). */
export interface ProjectFiles {
  resolve(rootId: string, rel: string): { root: Pick<FileRoot, 'id' | 'kind' | 'projectId'>; abs: string; rel: string };
  list(rootId: string, rel: string): { path: string; entries: DirEntry[]; truncated: boolean };
}

export interface ToolDeps {
  /** The scoped file service (AppContext.files). */
  files: ProjectFiles;
  /** The registered projects (AppContext.store.state.projects). */
  projects: () => ReadonlyArray<Pick<Project, 'id' | 'rootPath' | 'archived'>>;
  /** The Git executable chosen in Setup or discovered by hostGit. */
  git: () => string | undefined;
}

// ---------------------------------------------------------------- shared schema parts

export const projectIdSchema = z.string().regex(SAFE_ID_RE).describe('A registered project’s id, as the projects list gives it');
/** Relative, inside the project: no leading slash or drive, no ".." segment, nothing Windows refuses in a name. */
export const PLAIN_REL_RE = /^(?![\\/])(?!(?:.*[\\/])?\.\.(?:[\\/]|$))[^<>:"|?*\p{Cc}]*$/u;
export const relPathSchema = z.string().max(FILE_LIMITS.relChars).regex(PLAIN_REL_RE, 'A path relative to the project folder: no drive, leading slash, ".." or characters Windows refuses');
const count = z.number().int().nonnegative();
const iso = z.iso.datetime();

// ---------------------------------------------------------------- the project and its paths

const unavailableProject = () => new ToolError('denied', 'PROJECT_UNAVAILABLE', 'That project is not available to this caller.');

/** The project's folder as the Explorer sees it, for this caller; one refusal for every reason it is not available. */
function projectRoot(deps: ToolDeps, ctx: ToolContext, projectId: string): { id: string; rootId: string; abs: string } {
  if (ctx.caller.projects && !ctx.caller.projects.includes(projectId)) throw unavailableProject();
  const p = deps.projects().find((x) => x.id === projectId);
  if (!p || p.archived || !p.rootPath) throw unavailableProject();
  const rootId = `project:${p.id}`;
  let r: ReturnType<ProjectFiles['resolve']>;
  try {
    r = deps.files.resolve(rootId, '');
  } catch {
    throw unavailableProject();
  }
  if (r.root.kind !== 'project' || r.root.projectId !== p.id) throw unavailableProject();
  ctx.target(p.id);
  return { id: p.id, rootId, abs: r.abs };
}

/** FileService's refusals as tool results, with fixed messages (a future service message might name a path). */
function fileError(error: unknown): ToolError {
  const e = error as { code?: string; message?: string };
  switch (e?.code) {
    case 'PATH_OUT_OF_SCOPE':
      return new ToolError('denied', 'PATH_OUT_OF_SCOPE', 'That path is not inside the project folder.');
    case 'FORBIDDEN': {
      const why = /^Not available: ([A-Za-z ]{1,60})\.$/.exec(e.message ?? '')?.[1];
      return new ToolError('denied', 'PATH_BLOCKED', why ? `Not available to tools: ${why.toLowerCase()}.` : 'That path is not available to tools.');
    }
    case 'BAD_REQUEST':
      return new ToolError('invalid', 'INVALID_PATH', 'That is not a valid path inside the project.');
    case 'NOT_FOUND':
      return new ToolError('error', 'NOT_FOUND', 'Nothing by that name exists in the project.');
    case 'UNAVAILABLE':
      return new ToolError('error', 'UNAVAILABLE', 'That folder could not be read.');
    default:
      return error instanceof ToolError ? error : new ToolError('error', 'TOOL_FAILED', 'The tool failed.');
  }
}

function resolveIn(deps: ToolDeps, ctx: ToolContext, root: { id: string; rootId: string }, rel: string): { abs: string; rel: string } {
  let r: ReturnType<ProjectFiles['resolve']>;
  try {
    r = deps.files.resolve(root.rootId, rel);
  } catch (error) {
    throw fileError(error);
  }
  ctx.target(root.id, r.rel);
  return { abs: r.abs, rel: r.rel };
}

// ---------------------------------------------------------------- git.status

const gitFile = z.object({
  path: z.string(),
  status: z.string().regex(/^(?:[.MTADRCU]{2}|\?\?)$/),
  kind: z.enum(['modified', 'added', 'deleted', 'renamed', 'copied', 'type-changed', 'untracked', 'conflicted']),
  staged: z.boolean(),
  unstaged: z.boolean(),
  from: z.string().optional(),
  submodule: z.boolean().optional(),
}).strict();

const gitStatusInput = z.object({
  projectId: projectIdSchema,
  limit: z.number().int().min(1).max(1000).default(200).describe('At most this many files are listed; the counts cover all of them'),
}).strict();

const gitStatusOutput = z.object({
  projectId: z.string(),
  branch: z.string().nullable().describe('Null when HEAD is detached'),
  detached: z.boolean(),
  head: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/).nullable().describe('The full commit id; null before the first commit'),
  upstream: z.string().nullable(),
  ahead: count.nullable().describe('From local refs only: nothing is fetched'),
  behind: count.nullable(),
  operation: z.enum(['merge', 'rebase', 'cherry-pick', 'revert']).nullable(),
  clean: z.boolean(),
  counts: z.object({ staged: count, unstaged: count, untracked: count, conflicted: count, total: count }).strict(),
  files: z.array(gitFile).max(1000),
  filesTruncated: z.boolean(),
  checkedAt: iso,
}).strict();

const GIT_STATUS_MAX_BYTES = 8 * 1024 * 1024;

function sameFolder(a: string, b: string): boolean {
  const norm = (p: string) => {
    let real = path.resolve(p);
    try {
      real = fs.realpathSync.native(real);
    } catch {
      // compared as written
    }
    const n = real.replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? n.toLowerCase() : n;
  };
  return norm(a) === norm(b);
}

function gitStatusTool(deps: ToolDeps): ToolSpec {
  const notRepo = () => new ToolError('error', 'NOT_A_REPOSITORY', 'This project’s folder is not the top level of a Git repository.');
  return defineTool({
    id: 'git.status',
    name: 'Git status',
    description: 'Branch, HEAD, upstream with ahead and behind (from local refs; nothing is fetched), any merge or rebase in progress, and the changed files with counts, for a registered project whose folder is its repository’s top level. Read only: git runs with fixed arguments, no optional locks (the index is not refreshed), no fsmonitor, hooks or prompts.',
    category: 'git',
    input: gitStatusInput,
    output: gitStatusOutput,
    environment: 'service',
    providers: ['user'],
    permission: 'read',
    approval: 'none',
    timeoutMs: 15_000,
    cancellable: true,
    audit: 'observation',
    effects: { ...NO_EFFECTS, process: 'fixed-helper', readsFiles: true },
    availability: () => (deps.git() ? { state: 'available' } : { state: 'unavailable', reason: GIT_UNAVAILABLE }),
    async run(input, ctx) {
      const root = projectRoot(deps, ctx, input.projectId);
      const git = deps.git();
      if (!git) throw new ToolError('unavailable', 'GIT_NOT_FOUND', GIT_UNAVAILABLE);
      const opts = { signal: ctx.signal, timeoutMs: 15_000 };
      const top = await gitRead(git, root.abs, ['rev-parse', '--show-toplevel', '--git-dir'], { ...opts, maxBytes: 64 * 1024 });
      const [topLine, gitDirLine] = top.out.toString('utf8').split(/\r?\n/);
      // only an exact repository root is read, never an enclosing repository (the ceiling stops discovery above it too)
      if (top.code !== 0 || !topLine || !gitDirLine || !sameFolder(topLine, root.abs)) throw notRepo();
      const operation = operationIn(path.resolve(root.abs, gitDirLine));
      const st = await gitRead(git, root.abs, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal', '--ignore-submodules=dirty'], { ...opts, maxBytes: GIT_STATUS_MAX_BYTES });
      if (st.truncated) throw new ToolError('error', 'TOO_MANY_CHANGES', 'There are too many changed files to count here.');
      if (st.code !== 0) throw new ToolError('error', 'GIT_FAILED', 'Git could not read this repository’s status.');
      const parsed = parseStatusV2(st.out.toString('utf8'), input.limit);
      return { projectId: root.id, ...parsed, operation, clean: parsed.counts.total === 0, checkedAt: new Date().toISOString() };
    },
  });
}

// ---------------------------------------------------------------- files.list

const dirEntry = z.object({
  name: z.string(),
  kind: z.enum(['dir', 'file', 'link', 'other']),
  size: count.optional(),
  mtimeMs: z.number().optional(),
  hidden: z.boolean().optional(),
  blocked: z.string().optional().describe('Listed but never opened: why'),
}).strict();

const filesListInput = z.object({
  projectId: projectIdSchema,
  path: relPathSchema.default('').describe('A folder relative to the project folder; empty for the folder itself'),
  limit: z.number().int().min(1).max(FILE_LIMITS.listEntries).default(500),
}).strict();

const filesListOutput = z.object({
  projectId: z.string(),
  path: z.string().describe('The folder, relative to the project folder'),
  entries: z.array(dirEntry).max(FILE_LIMITS.listEntries),
  truncated: z.boolean(),
}).strict();

function filesListTool(deps: ToolDeps): ToolSpec {
  return defineTool({
    id: 'files.list',
    name: 'List a project folder',
    description: 'The entries of a folder inside a registered project, folders first, through the Explorer’s scoped file service. App data, .git internals, credentials-like files and links leading out of the project are listed with the reason they stay closed, never opened.',
    category: 'filesystem',
    input: filesListInput,
    output: filesListOutput,
    environment: 'service',
    providers: ['user'],
    permission: 'read',
    approval: 'none',
    timeoutMs: 5_000,
    cancellable: false,
    audit: 'observation',
    effects: { ...NO_EFFECTS, readsFiles: true },
    availability: () => ({ state: 'available' }),
    run(input, ctx) {
      const root = projectRoot(deps, ctx, input.projectId);
      const at = resolveIn(deps, ctx, root, input.path);
      let listed: ReturnType<ProjectFiles['list']>;
      try {
        listed = deps.files.list(root.rootId, at.rel);
      } catch (error) {
        throw fileError(error);
      }
      const entries = listed.entries.slice(0, input.limit).map((e) => ({
        name: e.name,
        kind: e.kind,
        ...(e.size !== undefined ? { size: e.size } : {}),
        ...(e.mtimeMs !== undefined ? { mtimeMs: e.mtimeMs } : {}),
        ...(e.hidden ? { hidden: true } : {}),
        ...(e.blocked ? { blocked: e.blocked } : {}),
      }));
      return { projectId: root.id, path: listed.path, entries, truncated: listed.truncated || listed.entries.length > entries.length };
    },
  });
}

// ---------------------------------------------------------------- files.read

const FILES_READ_MAX_CHARS = 200_000;

const filesReadInput = z.object({
  projectId: projectIdSchema,
  path: relPathSchema.min(1).describe('A file relative to the project folder'),
  maxChars: z.number().int().min(1).max(FILES_READ_MAX_CHARS).default(100_000).describe('At most this much text is returned; truncated says whether there was more'),
}).strict();

const filesReadOutput = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('text'),
    projectId: z.string(),
    path: z.string(),
    text: z.string().max(FILES_READ_MAX_CHARS).describe('Line endings shown as \\n; eol says what the file uses'),
    truncated: z.boolean(),
    chars: count.describe('The whole text’s length'),
    size: count,
    encoding: z.enum(['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be', 'unknown']).describe('unknown: neither UTF-8 nor UTF-16, shown as Latin-1'),
    eol: z.enum(['lf', 'crlf', 'cr']),
    mixedEol: z.boolean(),
    version: z.string().regex(/^[0-9a-f]{64}$/).describe('SHA-256 of the file’s bytes, as the Editor’s save checks it'),
    mtimeMs: z.number(),
  }).strict(),
  z.object({ kind: z.literal('binary'), projectId: z.string(), path: z.string(), size: count, media: z.boolean().describe('An image, audio, video, 3D model (STL, 3MF) or PDF file the Media panel shows') }).strict(),
  z.object({ kind: z.literal('too-large'), projectId: z.string(), path: z.string(), size: count, limit: count }).strict(),
]);

function filesReadTool(deps: ToolDeps): ToolSpec {
  return defineTool({
    id: 'files.read',
    name: 'Read a project file',
    description: 'The text of a file inside a registered project, through the Explorer’s scoped file service, bounded by maxChars. A binary file is reported as binary and a file over 4 MB as too large; neither is returned. App data, .git internals, credentials-like files and links leading out of the project are refused.',
    category: 'filesystem',
    input: filesReadInput,
    output: filesReadOutput,
    environment: 'service',
    providers: ['user'],
    permission: 'read',
    approval: 'none',
    timeoutMs: 5_000,
    cancellable: false,
    audit: 'observation',
    effects: { ...NO_EFFECTS, readsFiles: true },
    availability: () => ({ state: 'available' }),
    run(input, ctx) {
      const root = projectRoot(deps, ctx, input.projectId);
      const at = resolveIn(deps, ctx, root, input.path);
      if (!at.rel) throw new ToolError('invalid', 'NOT_A_FILE', 'Name a file inside the project.');
      let st: fs.Stats;
      try {
        st = fs.statSync(at.abs);
      } catch {
        throw new ToolError('error', 'NOT_FOUND', 'That file does not exist.');
      }
      if (!st.isFile()) throw new ToolError('invalid', 'NOT_A_FILE', 'That is not a file.');
      const base = { projectId: root.id, path: at.rel };
      if (st.size > FILE_LIMITS.textBytes) return { kind: 'too-large' as const, ...base, size: st.size, limit: FILE_LIMITS.textBytes };
      const buf = fs.readFileSync(at.abs);
      const decoded = decodeText(buf);
      if ('binary' in decoded) return { kind: 'binary' as const, ...base, size: buf.length, media: !!MEDIA_TYPES[path.extname(at.abs).toLowerCase()] };
      const { eol, mixed } = detectEol(decoded.text);
      const full = decoded.text.replace(/\r\n|\r/g, '\n');
      let cut = Math.min(full.length, input.maxChars);
      // never end on the first half of a surrogate pair
      if (cut < full.length && cut > 0 && /[\uD800-\uDBFF]/.test(full[cut - 1]!)) cut--;
      return {
        kind: 'text' as const,
        ...base,
        text: full.slice(0, cut),
        truncated: cut < full.length,
        chars: full.length,
        size: buf.length,
        encoding: 'unknown' in decoded ? ('unknown' as const) : decoded.encoding,
        eol,
        mixedEol: mixed,
        version: sha256Buffer(buf),
        mtimeMs: Math.round(st.mtimeMs),
      };
    },
  });
}

export function projectTools(deps: ToolDeps): ToolSpec[] {
  return [gitStatusTool(deps), filesListTool(deps), filesReadTool(deps)];
}
