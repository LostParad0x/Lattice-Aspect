import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import { trustedOrigin, type AppContext } from '../app.js';
import { body, coded, fail, jsonRoute } from '../lib/http.js';
import { clientProfileOf } from '../lib/client-profile.js';
import { GIT_READ_ARGS, GIT_READ_ENV, gitExecutable } from '../lib/git-safety.js';
import { isInside, looksLikeSecretPath } from '../lib/paths.js';
import { withoutServiceSecrets } from '../lib/service-secrets.js';
import { runGitTool } from '../agents/managed/git-broker.js';
import { canonicalRepositoryKey } from '../orchestration/worktrees.js';
import { closedPushSchema, orderSchema, prefsPatchSchema, snapshotCreateSchema, workspaceInputSchema, workspacePutSchema, workspacesExportSchema, WS_ID_RE, type ClientProfile } from '../../shared/workspaces.js';
import { sameKey } from '../lib/page-key.js';
import { SEEN_KEY_RE } from '../notifications/seen.js';
import { DRAFT_KINDS, draftKeyOk } from '../drafts/store.js';
import { listCreateSchema, listUpdateSchema, noteCreateSchema, noteUpdateSchema } from '../notes/store.js';
import { leaseReporter } from '../system/leases.js';
import { VAULT_WHO } from '../vault/types.js';

const execFileAsync = promisify(execFile);
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 200;
export const DIFF_SNAPSHOT_MAX_CONCURRENCY_PER_REQUEST = 4;
export const DIFF_SNAPSHOT_MAX_CONCURRENCY_GLOBAL = 6;

class BoundedConcurrencySemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
    } else {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    try {
      return await task();
    } finally {
      const next = this.waiters.shift();
      if (next) {
        // Transfer active permit directly to next waiter so active never overshoots maxConcurrent.
        next();
      } else {
        this.active -= 1;
      }
    }
  }
}

const globalDiffSnapshotLimiter = new BoundedConcurrencySemaphore(DIFF_SNAPSHOT_MAX_CONCURRENCY_GLOBAL);

export async function runWithBoundedDiffSnapshotConcurrency<T>(
  items: readonly T[],
  worker: (item: T) => Promise<void>,
  perRequestLimit = DIFF_SNAPSHOT_MAX_CONCURRENCY_PER_REQUEST,
): Promise<void> {
  if (items.length === 0) return;
  const laneCount = Math.max(1, Math.min(perRequestLimit, items.length));
  let cursor = 0;
  const runLane = async (): Promise<void> => {
    for (;;) {
      const idx = cursor;
      if (idx >= items.length) return;
      cursor = idx + 1;
      const item = items[idx]!;
      await globalDiffSnapshotLimiter.run(() => worker(item));
    }
  };
  await Promise.all(Array.from({ length: laneCount }, () => runLane()));
}

async function execGitTextAsync(gitExe: string, cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(gitExe, [...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
      env: { ...withoutServiceSecrets(process.env), ...GIT_READ_ENV },
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

async function execGitBufferAsync(gitExe: string, cwd: string, args: readonly string[]): Promise<Buffer | undefined> {
  try {
    const { stdout } = await execFileAsync(gitExe, [...args], {
      cwd,
      encoding: 'buffer',
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: MAX_SNAPSHOT_BYTES,
      env: { ...withoutServiceSecrets(process.env), ...GIT_READ_ENV },
    });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  } catch {
    return undefined;
  }
}

function parseDiffFilePaths(diffText: string): string[] {
  const seen = new Set<string>();
  for (const line of diffText.split(/\r?\n/)) {
    const m = /^diff --git a\/.+? b\/(.+)$/.exec(line);
    if (m?.[1]) {
      const norm = m[1].replace(/\\/g, '/').replace(/^\.\//, '');
      if (norm && !seen.has(norm)) seen.add(norm);
    }
  }
  return [...seen];
}

async function computeFileSnapshotSha(
  rootPath: string,
  repoTop: string,
  relPath: string,
  staged: boolean,
  gitExe: string | undefined,
): Promise<string | undefined> {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!norm || norm.includes('\0') || norm.split('/').some((seg) => !seg || seg === '.' || seg === '..') || looksLikeSecretPath(norm)) {
    return undefined;
  }
  if (staged && gitExe) {
    const relToRepo = path.relative(repoTop, path.resolve(rootPath, norm)).replace(/\\/g, '/');
    if (!relToRepo || relToRepo.startsWith('..') || path.isAbsolute(relToRepo)) return undefined;
    const buf = await execGitBufferAsync(gitExe, repoTop, [...GIT_READ_ARGS, 'show', `:${relToRepo}`]);
    if (!buf) return undefined;
    return createHash('sha256').update(buf).digest('hex');
  }
  const abs = path.resolve(rootPath, norm);
  if (!isInside(rootPath, abs)) return undefined;
  try {
    const st = await fs.promises.lstat(abs);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SNAPSHOT_BYTES) return undefined;
    const buf = await fs.promises.readFile(abs);
    return createHash('sha256').update(buf).digest('hex');
  } catch {
    return undefined;
  }
}

/**
 * The spatial workspace's routes: arrangements, drafts, app notes and checklists, scoped files, terminals and the
 * System panel's readings. None of them sends to a session, starts an agent or opens a provider link.
 */
export function registerSpatialRoutes(api: Hono, ctx: AppContext): void {
  const { workspaces, drafts, notes, files, terminals, system } = ctx;
  const wrap = jsonRoute;
  /** Vault edits (2026-10-22) count as the user's own action: the app's exact Origin plus this service start's approval
   * token, as for confirmations (routes.ts). A missing Origin is not proof; agents get no vault write from this. */
  const requireApproval = (c: Context, what = 'Vault edits') => {
    if (!trustedOrigin(c, c.req.header('origin'))) throw coded(`${what} are accepted only from the Lattice Aspect page itself.`, 'FORBIDDEN');
    if (!sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded('This page is from an earlier start of Lattice Aspect. Reload it and try again.', 'FORBIDDEN');
  };
  const idParam = (v: string | undefined, what = 'id') => {
    if (!v || !WS_ID_RE.test(v)) throw coded(`Invalid ${what}`, 'BAD_REQUEST');
    return v;
  };

  // ---------------------------------------------------------------- workspaces (arrangements only)
  // which client a request comes from: lib/client-profile.ts, decided by the service and never from the request's body
  const profileOf = (c: Context): ClientProfile => clientProfileOf(c, ctx);
  const pageInput = z.object({ page: z.string().uuid() }).strict();
  const localLayoutPage = (c: Context) => {
    requireApproval(c, 'Layout commands');
    if (c.get('listener')?.door) throw coded('Layout commands belong to the local workspace window.', 'FORBIDDEN');
  };
  api.post('/workspaces/agent/listen', wrap(async c => {
    localLayoutPage(c);
    const { page } = await body(c, pageInput);
    return { command: await ctx.agentNavigation.listen(page, c.req.raw.signal) };
  }));
  api.post('/workspaces/agent/ack', wrap(async c => {
    localLayoutPage(c);
    const { page, id, ok } = await body(c, pageInput.extend({ id: z.string().uuid(), ok: z.boolean() }));
    return { accepted: ctx.agentNavigation.acknowledge(page, id, ok) };
  }));
  api.get('/workspaces', wrap((c) => workspaces.payload(profileOf(c))));
  api.post('/workspaces', wrap(async (c) => workspaces.create(await body(c, workspaceInputSchema))));
  api.put('/workspaces/order', wrap(async (c) => (workspaces.setOrder((await body(c, orderSchema)).order), workspaces.payload(profileOf(c)))));
  api.patch('/workspaces/prefs', wrap(async (c) => workspaces.patchPrefs(await body(c, prefsPatchSchema), profileOf(c))));
  api.get('/workspaces/export', wrap((c) => {
    const ids = (c.req.query('ids') ?? '').split(',').filter((s) => WS_ID_RE.test(s));
    return workspaces.exportBundle(ids);
  }));
  api.post('/workspaces/import', wrap(async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw coded('That is not a workspaces file.', 'BAD_REQUEST');
    }
    const parsed = workspacesExportSchema.safeParse(raw);
    if (!parsed.success) throw coded('That is not a Lattice Aspect workspaces file.', 'BAD_REQUEST', { issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`) });
    return workspaces.importBundle(parsed.data);
  }));
  api.post('/workspaces/closed', wrap(async (c) => workspaces.pushClosed(await body(c, closedPushSchema))));
  api.post('/workspaces/closed/:id/take', wrap((c) => workspaces.takeClosed(idParam(c.req.param('id')))));
  api.post('/workspaces/removed/:id/restore', wrap((c) => workspaces.restoreRemoved(idParam(c.req.param('id')))));
  api.post('/workspaces/snapshots/:id/restore', wrap((c) => workspaces.restoreSnapshot(idParam(c.req.param('id')), profileOf(c))));
  api.delete('/workspaces/snapshots/:id', wrap((c) => (workspaces.removeSnapshot(idParam(c.req.param('id'))), { ok: true })));
  api.put('/workspaces/:id', wrap(async (c) => {
    const id = idParam(c.req.param('id'));
    const input = await body(c, workspacePutSchema);
    return workspaces.put(id, input.baseRevision, input.workspace, profileOf(c));
  }));
  api.delete('/workspaces/:id', wrap((c) => (workspaces.remove(idParam(c.req.param('id'))), workspaces.payload(profileOf(c)))));
  api.post('/workspaces/:id/snapshots', wrap(async (c) => workspaces.snapshot(idParam(c.req.param('id')), (await body(c, snapshotCreateSchema)).name, profileOf(c))));
  // "Use this arrangement on the PC" (2026-11-06): a tab's or door device's own arrangement becomes the desktop's, asked
  // for by hand and confirmed on the page (the page key, as every change); the desktop's is kept as a snapshot first
  api.post('/workspaces/:id/use-on-pc', wrap((c) => workspaces.useOnDesktop(idParam(c.req.param('id')), profileOf(c))));

  // ---------------------------------------------------------------- done until seen (2026-11-06, notifications/seen.ts)
  // Presentation only: reading the marks, and the page saying a Conversation panel for a session is drawn in a focused,
  // visible window. Neither touches a provider, a session's own read state or anything a session does.
  // The marks are the core's (upgrade plan 5.2, ctx.seen): they are kept while the Notifications module is off.
  api.get('/seen', wrap(() => ({ marks: ctx.seen.all() })));
  api.post('/seen', wrap(async (c) => {
    const { key } = await body(c, z.object({ key: z.string().regex(SEEN_KEY_RE) }).strict());
    return { mark: ctx.seen.look(key) ?? null };
  }));

  // ---------------------------------------------------------------- drafts (recoverable unsaved work, bounded)
  const draftKey = (c: Context) => {
    const key = c.req.query('key');
    if (!draftKeyOk(key)) throw coded('Invalid draft key', 'BAD_REQUEST');
    return key;
  };
  api.get('/drafts', wrap((c) => ({ drafts: drafts.list(c.req.query('prefix') ?? undefined) })));
  api.get('/drafts/item', wrap((c) => drafts.get(draftKey(c)) ?? { missing: true }));
  api.put('/drafts/item', wrap(async (c) => {
    const key = draftKey(c);
    const input = await body(c, z.object({ kind: z.enum(DRAFT_KINDS), text: z.string(), meta: z.record(z.union([z.string().max(400), z.number(), z.boolean()])).optional() }));
    return drafts.put(key, input.kind, input.text, input.meta);
  }));
  api.delete('/drafts/item', wrap((c) => (drafts.remove(draftKey(c)), { ok: true })));

  // ---------------------------------------------------------------- app notes and checklists
  api.get('/notes', wrap((c) => ({ notes: notes.listNotes({ query: c.req.query('q') ?? undefined, projectId: c.req.query('projectId') ?? undefined, workspaceId: c.req.query('workspaceId') ?? undefined, tag: c.req.query('tag') ?? undefined }), tags: notes.tags() })));
  api.post('/notes', wrap(async (c) => notes.createNote(await body(c, noteCreateSchema))));
  api.get('/notes/:id', wrap((c) => notes.getNote(idParam(c.req.param('id'), 'note id'))));
  api.patch('/notes/:id', wrap(async (c) => notes.updateNote(idParam(c.req.param('id'), 'note id'), await body(c, noteUpdateSchema))));
  api.delete('/notes/:id', wrap(async (c) => (notes.deleteNote(idParam(c.req.param('id'), 'note id'), (await body(c, z.object({ baseRevision: z.number().int() }))).baseRevision), { ok: true })));
  api.get('/tasks', wrap((c) => ({ lists: notes.listLists({ projectId: c.req.query('projectId') ?? undefined, workspaceId: c.req.query('workspaceId') ?? undefined }) })));
  api.post('/tasks', wrap(async (c) => notes.createList(await body(c, listCreateSchema))));
  api.get('/tasks/:id', wrap((c) => notes.getList(idParam(c.req.param('id'), 'checklist id'))));
  api.patch('/tasks/:id', wrap(async (c) => notes.updateList(idParam(c.req.param('id'), 'checklist id'), await body(c, listUpdateSchema))));
  api.delete('/tasks/:id', wrap(async (c) => (notes.deleteList(idParam(c.req.param('id'), 'checklist id'), (await body(c, z.object({ baseRevision: z.number().int() }))).baseRevision), { ok: true })));

  // ---------------------------------------------------------------- files (scoped; the vault is read-only except the
  // folders the owner chose, 2026-10-22, and only from his own page)
  api.get('/files/roots', wrap(() => ({ roots: files.roots().map(({ path: p, ...r }) => ({ ...r, path: p })) })));
  api.get('/files/list', wrap((c) => files.list(c.req.query('root'), c.req.query('path') ?? '')));
  api.get('/files/stat', wrap((c) => files.stat(c.req.query('root'), c.req.query('path') ?? '')));
  api.get('/files/read', wrap((c) => files.readText(c.req.query('root'), c.req.query('path') ?? '')));
  api.get('/files/find', wrap((c) => files.find(c.req.query('root'), c.req.query('path') ?? '', c.req.query('q') ?? '')));
  api.put('/files/write', wrap(async (c) => {
    const input = await body(c, z.object({ root: z.string().max(200), path: z.string().max(1024), text: z.string().max(4 * 1024 * 1024), encoding: z.enum(['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be']), eol: z.enum(['lf', 'crlf', 'cr']), baseVersion: z.string().regex(/^[0-9a-f]{64}$/).nullable(), makeParents: z.boolean().optional() }));
    if (files.root(input.root).kind === 'vault') requireApproval(c);
    // the vault records who wrote each version (upgrade plan 2.0): here, the owner from his own page
    return files.writeText({ ...input, who: VAULT_WHO.ownerPage('editor') });
  }));
  api.post('/files/mkdir', wrap(async (c) => {
    const input = await body(c, z.object({ root: z.string().max(200), path: z.string().max(1024) }));
    if (files.root(input.root).kind === 'vault') requireApproval(c);
    return files.mkdir(input.root, input.path);
  }));
  // Explorer file operations (2026-10-30): rename/move inside one root, and recycle to Agentic OS's own folder (never a
  // permanent delete). The vault still needs an approval each time.
  api.post('/files/rename', wrap(async (c) => {
    const input = await body(c, z.object({ root: z.string().max(200), from: z.string().min(1).max(1024), to: z.string().min(1).max(1024) }));
    if (files.root(input.root).kind === 'vault') requireApproval(c);
    return files.rename(input.root, input.from, input.to);
  }));
  api.post('/files/recycle', wrap(async (c) => {
    const input = await body(c, z.object({ root: z.string().max(200), path: z.string().min(1).max(1024) }));
    if (files.root(input.root).kind === 'vault') requireApproval(c);
    return files.recycle(input.root, input.path);
  }));
  // Diff review (2026-10-30): a project's working-tree status and diff, read only, through the same hardened host Git as
  // the agents' Git tools (git-broker.ts: fixed argument vectors, no pager, external diff, hooks or locks). Projects only.
  api.get('/files/diff', wrap(async (c) => {
    const root = files.root(c.req.query('root'));
    if (root.kind !== 'project') throw coded('Diff review is for project folders.', 'BAD_REQUEST');
    const staged = c.req.query('staged') === '1', file = c.req.query('path') || undefined;
    const normRequestedFile = file ? file.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '') : undefined;
    const status = await runGitTool(root.path, 'agentic_git_status', {}, process.env);
    const diff = await runGitTool(root.path, 'agentic_git_diff', { ...(staged ? { staged: true } : {}), ...(file ? { paths: [file] } : {}) }, process.env);
    let baseRef: string | undefined;
    let repoTop = root.path;
    const fileSnapshotShas: Record<string, string> = {};
    if (status.success) {
      const gitExe = gitExecutable();
      if (gitExe) {
        const [topOut, headOut] = await Promise.all([
          execGitTextAsync(gitExe, root.path, [...GIT_READ_ARGS, 'rev-parse', '--show-toplevel']),
          execGitTextAsync(gitExe, root.path, [...GIT_READ_ARGS, 'rev-parse', '--verify', '-q', 'HEAD']),
        ]);
        if (topOut) repoTop = topOut;
        if (headOut && /^[0-9a-f]{40,64}$/i.test(headOut)) baseRef = headOut.toLowerCase();
      }
      // Prioritize single-file Editor open/save queries by hashing ONLY the requested file;
      // full Diff Review hashes bounded changed files through the per-request & global concurrency caps.
      const bounded = normRequestedFile
        ? [normRequestedFile]
        : parseDiffFilePaths(diff.text).slice(0, MAX_SNAPSHOT_FILES);
      await runWithBoundedDiffSnapshotConcurrency(bounded, async (rel) => {
        const digest = await computeFileSnapshotSha(root.path, repoTop, rel, staged, gitExe);
        if (digest) fileSnapshotShas[rel] = digest;
      });
    }
    const repositoryKey = canonicalRepositoryKey(repoTop);
    const snapshotKeys = Object.keys(fileSnapshotShas);
    const afterSnapshotSha = normRequestedFile
      ? fileSnapshotShas[normRequestedFile]
      : snapshotKeys.length === 1
        ? fileSnapshotShas[snapshotKeys[0]!]
        : undefined;
    return {
      root: root.id,
      staged,
      status: status.text,
      statusOk: status.success,
      diff: diff.text,
      diffOk: diff.success,
      repositoryKey,
      ...(baseRef ? { baseRef } : {}),
      ...(afterSnapshotSha ? { afterSnapshotSha } : {}),
      ...(snapshotKeys.length > 0 ? { fileSnapshotShas } : {}),
    };
  }));
  api.get('/files/vault-writable', wrap(() => ({ folders: files.vaultWritable() })));
  api.put('/files/vault-writable', wrap(async (c) => {
    requireApproval(c);
    return { folders: files.setVaultWritable((await body(c, z.object({ folders: z.array(z.string().max(1024)).max(20) }))).folders) };
  }));
  // ---------------------------------------------------------------- opening outside Agentic OS (2026-10-22)
  // Only the desktop window acts (Show in Explorer, Open with default app, Open in an app the owner added): its main process
  // asks the service to resolve a target with the Explorer's own scoping, checks it again, acts, then records the
  // outcome here. Neither route opens anything; both are refused through the remote door and need the page's approval.
  const desktopOnly = (c: Context) => {
    if (c.get('listener')?.door) throw coded('Opening files and apps happens only in the desktop window on the PC.', 'FORBIDDEN');
    requireApproval(c, 'Requests to open files and apps');
  };
  const purpose = z.enum(['reveal', 'open', 'launch']);
  api.post('/desktop/target', wrap(async (c) => {
    desktopOnly(c);
    const input = await body(c, z.object({ root: z.string().max(200), path: z.string().max(1024), purpose }).strict());
    const r = files.resolve(input.root, input.path);
    let st: fs.Stats;
    try { st = fs.statSync(r.abs); } catch { throw coded('That file or folder no longer exists.', 'NOT_FOUND'); }
    const kind = st.isDirectory() ? 'dir' as const : st.isFile() ? 'file' as const : undefined;
    if (!kind) throw coded('That is not a file or folder.', 'BAD_REQUEST');
    if (input.purpose === 'open' && kind !== 'file') throw coded('Only files open with their default app; use Show in Explorer for a folder.', 'BAD_REQUEST');
    return { abs: r.abs, rootPath: r.root.path, kind, rel: r.rel, root: r.root.id, ...(r.root.projectId ? { projectId: r.root.projectId } : {}) };
  }));
  api.post('/desktop/record', wrap(async (c) => {
    desktopOnly(c);
    const input = await body(c, z.object({ purpose, root: z.string().max(200), path: z.string().max(1024), app: z.object({ name: z.string().max(80), exe: z.string().max(400) }).strict().optional(), outcome: z.enum(['done', 'refused', 'cancelled', 'failed']), detail: z.string().max(300).optional() }).strict());
    const root = files.roots().find((r) => r.id === input.root);
    const what = input.path || root?.label || input.root;
    const verb = input.purpose === 'reveal' ? 'Showed in Explorer' : input.purpose === 'open' ? 'Opened with its default app' : `Opened in ${input.app?.name ?? 'an app'}`;
    const summary = input.outcome === 'done' ? `${verb}: ${what}` : `${verb} ${input.outcome === 'cancelled' ? 'cancelled' : input.outcome === 'refused' ? 'refused' : 'failed'}: ${what}${input.detail ? ` (${input.detail})` : ''}`;
    ctx.store.appendEvent({ type: `desktop.${input.purpose}.${input.outcome}`, entityType: 'desktop', entityId: `${input.root}:${input.path}`.slice(0, 1300), ...(root?.projectId ? { projectId: root.projectId } : {}), actor: { kind: 'user', name: 'desktop window' }, summary, payload: { root: input.root, path: input.path, ...(input.app ? { app: input.app } : {}), ...(input.detail ? { detail: input.detail } : {}) } });
    return { ok: true };
  }));
  api.get('/files/media', async (c) => {
    try {
      const m = files.media(c.req.query('root'), c.req.query('path') ?? '');
      const headers: Record<string, string> = {
        'Content-Type': m.type,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        // a file opened directly (an SVG especially) can run nothing and load nothing
        'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(m.name)}`,
        'Accept-Ranges': 'bytes',
        'Last-Modified': new Date(m.mtimeMs).toUTCString(),
      };
      let status: 200 | 206 = 200;
      let start = 0;
      let end = m.size - 1;
      const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.header('range') ?? '');
      if (range && (range[1] || range[2])) {
        start = range[1] ? Number(range[1]) : Math.max(0, m.size - Number(range[2]));
        end = range[1] && range[2] ? Math.min(Number(range[2]), m.size - 1) : m.size - 1;
        if (!(start <= end && start < m.size)) return c.body(null, 416, { 'Content-Range': `bytes */${m.size}` });
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${m.size}`;
      }
      const length = Math.max(0, end - start + 1);
      headers['Content-Length'] = String(length);
      // a HEAD request (or an empty file) gets the headers alone: nothing is opened that no one will read
      if (c.req.method === 'HEAD' || !length) return c.body(null, status, headers);
      // Opened here, so a file that is locked or gone is still an error answer, not a cut-off one; then streamed from
      // disk (a model or a PDF can be 256 MB, and pdf.js may ask for a long range), never read whole into memory.
      const fd = fs.openSync(m.abs, 'r');
      return c.body(Readable.toWeb(fs.createReadStream(m.abs, { fd, start, end, autoClose: true })) as ReadableStream<Uint8Array>, status, headers);
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---------------------------------------------------------------- terminals (created only by an explicit request)
  api.get('/terminals', wrap(async () => ({ sessions: terminals.list(), availability: await terminals.availability() })));
  api.post('/terminals', wrap(async (c) => terminals.create(await body(c, z.object({ root: z.string().max(200), path: z.string().max(1024).default(''), shell: z.string().max(400).optional(), cols: z.number().int().optional(), rows: z.number().int().optional() })))));
  api.get('/terminals/:id', wrap((c) => {
    const rec = terminals.get(idParam(c.req.param('id'), 'terminal id'));
    if (!rec) throw coded('Terminal session not found', 'NOT_FOUND');
    return rec;
  }));
  api.post('/terminals/:id/end', wrap((c) => terminals.end(idParam(c.req.param('id'), 'terminal id'))));

  // ---------------------------------------------------------------- system readings (measurements apart from health)
  api.get('/system/resources', wrap(() => system.reading()));
  // The heavy-job leases (upgrade plan 1.1): who holds what on this PC and who waits. Read only; there is no route that
  // takes, releases or cancels a lease.
  const leases = leaseReporter(ctx.config.appRoot);
  api.get('/system/leases', wrap(() => leases()));
}
