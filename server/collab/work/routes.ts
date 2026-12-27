import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { isInside } from '../../lib/paths.js';
import { sameKey } from '../../lib/page-key.js';
import { FILE_LIMITS, MEDIA_TYPES, PREVIEW_EXTS } from '../../files/service.js';
import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError, type CollabBody, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import { RECORD_ID_RE } from '../../../shared/collab/room.js';
import { ARTIFACT_BODY_MAX, ARTIFACT_LIMITS, artifactRouteBodies, type ArtifactOp, type CollabWorkCode } from '../../../shared/collab/artifacts.js';
import { ISSUE_BODY_MAX, sharedIssueRouteBodies, type SharedIssueOp } from '../../../shared/collab/issues.js';
import { ISSUE_STATUSES, OPEN_STATUSES, type IssueStatus } from '../../../shared/issues.js';
import type { CollabService } from '../service.js';
import { BoundaryRefusal, installAt, resolveSource } from './install.js';

/**
 * Artifacts, shared issues and evidence: the service's routes (package 3C), registered by the collaboration module beside
 * the room's, only while the module is on. All are under /api/collab/projects/:id:
 *
 *   GET  artifacts                                      the project's artifacts (?after=&limit=), each with its head version
 *   POST artifacts                                      a new artifact from a file in this PC's folder for the project
 *   GET  artifacts/:art                                 one artifact with every version, its reservation and where each version's bytes stand here
 *   GET  artifacts/:art/comments, POST …/comments        its comments; a comment (on a version or the artifact)
 *   POST artifacts/:art/versions                        a new version from the artifact's file in this PC's folder, on a base
 *   POST artifacts/:art/versions/:ver/accept            makes a version the head (against the artifact's revision)
 *   POST artifacts/:art/reserve, …/release              an editing reservation that lapses; releasing it
 *   POST artifacts/:art/versions/:ver/fetch, …/cancel   fetches a version's bytes to this PC (on demand), or stops it
 *   POST artifacts/:art/versions/:ver/install           installs a verified version at its place in this PC's folder
 *   GET  artifacts/:art/versions/:ver/preview           the version's bytes for the Media panel, as the app's own preview serves files
 *   GET  issues, POST issues                            the shared issues (?status=&after=&limit=); a new one
 *   POST issues/share                                   shares an issue from this PC's Issues board into the project
 *   GET  issues/:iss                                    one issue with its attempts, verifications and history
 *   POST issues/:iss/update|transition|attempts|fix|verify   changes, each against the issue's revision
 *   GET  evidence, POST evidence, GET evidence/:ev      evidence (?issue=&after=&limit=); a record; one record
 *
 * The folder an artifact is read from or installed into is always this PC's own: the local project the shared project is
 * attached to (the side table, package 2E), never a path from the page or a peer. Reads need the page key. Every change
 * needs the page key, this start's approval token and the app's Origin, checked before the body; bodies are bounded and
 * strict. Previews go through the app's own media rules (the Media panel's types and size limits, a sandboxed answer).
 *
 * The remote door (as the room's, 3B): reading everything, commenting on an artifact, and fetching or stopping a fetch of
 * a version to this PC are allowed (none widens anyone's access or changes the project's records beyond a comment);
 * creating, proposing, accepting, reserving, installing, issues and evidence answer 403 through the door.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Results, shared issues and their records change only in Lattice Aspect on the PC. Through remote access you can read them, comment and download files.';
const NO_FOLDER = 'This shared project is not attached to a local project with a folder on this PC, so there is nowhere to read or install a file.';
const BASE = '/collab/projects/:id';

export const WORK_DOOR_ALLOWED: ReadonlySet<string> = new Set([
  `POST ${BASE}/artifacts/:art/comments`, `POST ${BASE}/artifacts/:art/versions/:ver/fetch`, `POST ${BASE}/artifacts/:art/versions/:ver/cancel`,
]);

export class WorkRouteError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413 | 415 | 429 | 502 | 503 | 504;
  readonly current?: unknown;
  constructor(message: string, code: string, status: WorkRouteError['status'], current?: unknown) {
    super(message);
    this.name = 'WorkRouteError';
    this.code = code;
    this.status = status;
    if (current !== undefined) this.current = current;
  }
}

const REFUSAL: Record<CollabWorkCode, [string, WorkRouteError['status']]> = {
  'no-identity': ['IDENTITY_NEEDED', 409], 'not-open': ['NOT_OPEN', 409], 'not-joined': ['NOT_JOINED', 409], 'access-removed': ['ACCESS_REMOVED', 409],
  'not-found': ['NOT_FOUND', 404], 'not-allowed': ['NOT_ALLOWED', 403], invalid: ['BAD_REQUEST', 400], limit: ['LIMIT', 429], conflict: ['CONFLICT', 409],
  'read-only': ['READ_ONLY', 403], 'key-reused': ['KEY_REUSED', 409], 'in-doubt': ['IN_DOUBT', 409], path: ['PATH_REFUSED', 400], changed: ['FILE_CHANGED', 409],
  'local-changes': ['LOCAL_CHANGES', 409], unavailable: ['NOT_HERE', 409], corrupt: ['CORRUPT', 409], 'disk-space': ['DISK_SPACE', 409], quota: ['QUOTA', 409], failed: ['ENGINE_FAILED', 502],
};
const REJECTED: Record<string, [string, WorkRouteError['status'], string]> = {
  'revision-conflict': ['CONFLICT', 409, 'It changed since you read it; here it is as it is now.'],
  'not-allowed': ['NOT_ALLOWED', 403, 'The host did not allow this.'],
  'unknown-resource': ['NOT_FOUND', 404, 'There is no such thing you can see.'],
  'unknown-scope': ['NOT_FOUND', 404, 'There is no such scope you hold.'],
  'unknown-member': ['NOT_FOUND', 404, 'That person is not a member of this project.'],
  'unknown-agent': ['NOT_FOUND', 404, 'That agent is not offered to this project.'],
  'invalid-payload': ['BAD_REQUEST', 400, 'The host found the details not valid.'],
  exists: ['EXISTS', 409, 'That already exists in this project.'],
  'no-change': ['NO_CHANGE', 409, 'That is already so.'],
  limit: ['LIMIT', 429, 'The project holds as many of these as it may.'],
};

function answer(c: Context, error: unknown) {
  if (error instanceof BoundaryRefusal) {
    const [code, status] = error.code === 'not-found' ? ['NOT_FOUND', 404] as const : REFUSAL[error.code];
    return c.json({ error: error.message, code }, status);
  }
  if (error instanceof WorkRouteError) return c.json({ error: error.message, code: error.code, ...(error.current !== undefined ? { current: error.current } : {}) }, error.status);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Try again with the same request key.', code: 'ENGINE_TIMEOUT' }, 504);
    if (error.code === 'BAD_REQUEST') return c.json({ error: 'The engine found the request not valid.', code: 'BAD_REQUEST' }, 400);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const param = (c: Context, name: string, re: RegExp, what: string): string => {
  const v = c.req.param(name) ?? '';
  if (!re.test(v) || v.length > 160) throw new WorkRouteError(`That is not ${what}.`, 'BAD_REQUEST', 400);
  return v;
};
const projectOf = (c: Context) => param(c, 'id', SHARED_PROJECT_ID_RE, 'a shared project\'s id') as CollabBody<'artifact.list'>['projectId'];
const artifactOf = (c: Context) => param(c, 'art', RECORD_ID_RE, 'an artifact\'s id');
const versionOf = (c: Context) => param(c, 'ver', RECORD_ID_RE, 'a version\'s id');
const issueOf = (c: Context) => param(c, 'iss', RECORD_ID_RE, 'an issue\'s id');
const evidenceOf = (c: Context) => param(c, 'ev', RECORD_ID_RE, 'an evidence record\'s id');
const cursorQuery = (c: Context, name: string): string | undefined => {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  if (!/^p[0-9]{1,15}$/.test(raw)) throw new WorkRouteError(`${name} is a page position this route gave.`, 'BAD_REQUEST', 400);
  return raw;
};
const limitQuery = (c: Context): number | undefined => {
  const raw = c.req.query('limit');
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > ARTIFACT_LIMITS.pageItems) throw new WorkRouteError(`limit is a whole number from 1 to ${ARTIFACT_LIMITS.pageItems}.`, 'BAD_REQUEST', 400);
  return Number(raw);
};

/** This PC's own folder for a shared project: the attached local project's folder (2E's side table), or a refusal. */
export function localRoot(ctx: AppContext, s: CollabService, projectId: string): string {
  const localId = s.table.get(projectId)?.localProjectId;
  const project = localId ? ctx.store.state.projects.find((p) => p.id === localId) : undefined;
  if (!project?.rootPath || !path.isAbsolute(project.rootPath)) throw new WorkRouteError(NO_FOLDER, 'NO_LOCAL_FOLDER', 409);
  return project.rootPath;
}

/** A file the engine names for a version: only one in this project's own content store, of the version's length. */
function storeFile(ctx: AppContext, projectId: string, file: string, length: number): string {
  const blobs = path.join(ctx.config.dataDir, 'collab', 'projects', projectId, 'blobs');
  let real: string, root: string;
  try { real = fs.realpathSync(file); root = fs.realpathSync(blobs); } catch { throw new WorkRouteError('That version\'s bytes are not on this PC.', 'NOT_HERE', 409); }
  if (!isInside(root, real)) throw new WorkRouteError('That version\'s bytes are not on this PC.', 'NOT_HERE', 409);
  const st = fs.statSync(real);
  if (!st.isFile() || st.size !== length) throw new WorkRouteError('That version\'s bytes on this PC are damaged.', 'CORRUPT', 409);
  return real;
}

/**
 * Follows the work engine's events for this service, once (package W1): the ids-only `work-change` (artifacts, shared
 * issues, evidence) becomes the existing live message (`{ type: 'collab', k: 'project', p }`), as the room's and
 * knowledge's do, so the Artifacts and Issues tabs read again at once. Nothing of the record travels in it.
 */
const attached = new WeakSet<CollabService>();
export function attachWork(ctx: AppContext): void {
  const s = ctx.collab;
  if (!s || attached.has(s)) return;
  attached.add(s);
  s.supervisor.on('work-change', (e) => { s.feed.change('project', e.projectId); });
}

export function registerWorkRoutes(api: Hono, ctx: AppContext): void {
  const service = (): CollabService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    attachWork(ctx);
    return ctx.collab;
  };
  const ask = async <O extends ArtifactOp | SharedIssueOp>(s: CollabService, op: O, b: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> => {
    const r = await s.supervisor.request(op as CollabOp & O, b) as { ok?: boolean; code?: CollabWorkCode; message?: string };
    if (r.ok === false) {
      const [code, status] = REFUSAL[r.code ?? 'failed'] ?? REFUSAL.failed;
      throw new WorkRouteError(r.message || 'The engine could not do that.', code, status);
    }
    return r as Extract<CollabResult<O>, { ok: true }>;
  };
  const changed = <T extends { durability: string; code: string | null; current?: unknown }>(r: T): T => {
    if (r.durability !== 'rejected') return r;
    const [code, status, text] = REJECTED[r.code ?? ''] ?? ['REJECTED', 409, 'The host did not accept this.'];
    throw new WorkRouteError(text, code, status, r.current ?? undefined);
  };

  const limits = {
    artifact: bodyLimit({ maxSize: ARTIFACT_BODY_MAX, onError: (c) => c.json({ error: `This request is at most ${ARTIFACT_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) }),
    issue: bodyLimit({ maxSize: ISSUE_BODY_MAX, onError: (c) => c.json({ error: `This request is at most ${ISSUE_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) }),
  };
  const read = (route: string, fn: (s: CollabService, c: Context) => unknown) => api.get(`${BASE}${route}`, async (c) => {
    try { return c.json(await fn(service(), c)); } catch (error) { return answer(c, error); }
  });
  const post = (route: string, size: keyof typeof limits, fn: (s: CollabService, c: Context) => unknown) => {
    const full = `${BASE}${route}`;
    api.post(full, limits[size], async (c) => {
      try {
        const s = service();
        if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
        if (c.get('listener')?.door && !WORK_DOOR_ALLOWED.has(`POST ${full}`)) throw coded(DOOR_TEXT, 'FORBIDDEN');
        return c.json(await fn(s, c));
      } catch (error) {
        return answer(c, error);
      }
    });
  };

  // ---------------------------------------------------------------- artifacts
  read('/artifacts', async (s, c) => { const r = await ask(s, 'artifact.list', { projectId: projectOf(c), after: cursorQuery(c, 'after'), limit: limitQuery(c) }); return { artifacts: r.artifacts, total: r.total, next: r.next }; });
  post('/artifacts', 'artifact', async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, artifactRouteBodies.create);
    // the execution boundary, here in the service as the disk bridge's is: the path is walked inside this PC's own folder
    const src = await resolveSource(localRoot(ctx, s, projectId), b.path);
    return changed(await ask(s, 'artifact.create', { projectId, file: src.abs, ...b }));
  });
  read('/artifacts/:art', async (s, c) => (await ask(s, 'artifact.get', { projectId: projectOf(c), artifactId: artifactOf(c) })).artifact);
  read('/artifacts/:art/comments', async (s, c) => { const r = await ask(s, 'artifact.comments', { projectId: projectOf(c), artifactId: artifactOf(c), after: cursorQuery(c, 'after'), limit: limitQuery(c) }); return { comments: r.comments, next: r.next }; });
  post('/artifacts/:art/comments', 'artifact', async (s, c) => { const projectId = projectOf(c), artifactId = artifactOf(c); const b = await body(c, artifactRouteBodies.comment); return changed(await ask(s, 'artifact.comment', { projectId, artifactId, ...b })); });
  post('/artifacts/:art/versions', 'artifact', async (s, c) => {
    const projectId = projectOf(c), artifactId = artifactOf(c);
    const b = await body(c, artifactRouteBodies.propose);
    const root = localRoot(ctx, s, projectId);
    // the artifact's own canonical path, as the log carries it, walked inside this PC's folder
    const art = (await ask(s, 'artifact.get', { projectId, artifactId })).artifact;
    const src = await resolveSource(root, art.path);
    return changed(await ask(s, 'artifact.propose', { projectId, artifactId, file: src.abs, ...b }));
  });
  post('/artifacts/:art/versions/:ver/accept', 'artifact', async (s, c) => { const projectId = projectOf(c), artifactId = artifactOf(c), versionId = versionOf(c); const b = await body(c, artifactRouteBodies.accept); return changed(await ask(s, 'artifact.accept', { projectId, artifactId, versionId, ...b })); });
  post('/artifacts/:art/reserve', 'artifact', async (s, c) => { const projectId = projectOf(c), artifactId = artifactOf(c); const b = await body(c, artifactRouteBodies.reserve); return changed(await ask(s, 'artifact.reserve', { projectId, artifactId, ...b })); });
  post('/artifacts/:art/release', 'artifact', async (s, c) => { const projectId = projectOf(c), artifactId = artifactOf(c); const b = await body(c, artifactRouteBodies.release); return changed(await ask(s, 'artifact.release', { projectId, artifactId, ...b })); });
  post('/artifacts/:art/versions/:ver/fetch', 'artifact', async (s, c) => {
    const projectId = projectOf(c), artifactId = artifactOf(c), versionId = versionOf(c);
    await body(c, artifactRouteBodies.fetch);
    const r = await ask(s, 'artifact.fetch', { projectId, artifactId, versionId });
    return { availability: r.availability, transfer: r.transfer };
  });
  post('/artifacts/:art/versions/:ver/cancel', 'artifact', async (s, c) => {
    const projectId = projectOf(c), artifactId = artifactOf(c), versionId = versionOf(c);
    await body(c, artifactRouteBodies.fetch);
    return { cancelled: (await ask(s, 'artifact.cancel', { projectId, artifactId, versionId })).cancelled };
  });
  post('/artifacts/:art/versions/:ver/install', 'artifact', async (s, c) => {
    const projectId = projectOf(c), artifactId = artifactOf(c), versionId = versionOf(c);
    const b = await body(c, artifactRouteBodies.install);
    const root = localRoot(ctx, s, projectId);
    // verified again by the engine (deep), then copied with a hash as it is written, and only then put in place
    const r = await ask(s, 'artifact.local', { projectId, artifactId, versionId, deep: true });
    const done = await installAt({ root, rel: r.path, source: storeFile(ctx, projectId, r.file, r.length), hash: r.hash, length: r.length, known: new Set(r.known), replace: b.replace });
    return { path: done.path, hash: r.hash, replaced: done.replaced };
  });
  api.get(`${BASE}/artifacts/:art/versions/:ver/preview`, async (c) => {
    try {
      const s = service();
      const projectId = projectOf(c);
      const r = await ask(s, 'artifact.local', { projectId, artifactId: artifactOf(c), versionId: versionOf(c), deep: false });
      // the Media panel's own rules: only its kinds of file, within its size limits, answered so it can run nothing
      const ext = path.extname(r.name).toLowerCase() || path.extname(r.path).toLowerCase();
      const type = MEDIA_TYPES[ext];
      if (!type) throw new WorkRouteError('That kind of file has no preview in Lattice Aspect.', 'UNSUPPORTED', 415);
      const max = PREVIEW_EXTS.has(ext) && ctx.modules.on('previews') ? FILE_LIMITS.previewBytes : FILE_LIMITS.mediaBytes;
      if (r.length > max) throw new WorkRouteError(`That file is larger than the ${max / 1024 / 1024} MB a preview shows.`, 'TOO_LARGE', 413);
      const real = storeFile(ctx, projectId, r.file, r.length);
      const st = fs.statSync(real);
      const headers: Record<string, string> = {
        'Content-Type': type,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(r.name)}`,
        'Content-Length': String(st.size),
      };
      if (!st.size) return c.body(null, 200, headers);
      const fd = fs.openSync(real, 'r');
      return c.body(Readable.toWeb(fs.createReadStream(real, { fd, autoClose: true })) as ReadableStream<Uint8Array>, 200, headers);
    } catch (error) { return answer(c, error); }
  });

  // ---------------------------------------------------------------- shared issues
  read('/issues', async (s, c) => {
    const raw = c.req.query('status');
    if (raw !== undefined && raw !== '' && !(ISSUE_STATUSES as readonly string[]).includes(raw)) throw new WorkRouteError(`status is one of ${ISSUE_STATUSES.join(', ')}.`, 'BAD_REQUEST', 400);
    const r = await ask(s, 'issue.list', { projectId: projectOf(c), status: raw ? raw as IssueStatus : undefined, after: cursorQuery(c, 'after'), limit: limitQuery(c) });
    return { issues: r.issues, total: r.total, next: r.next };
  });
  post('/issues', 'issue', async (s, c) => { const projectId = projectOf(c); const b = await body(c, sharedIssueRouteBodies.create); return changed(await ask(s, 'issue.create', { projectId, ...b })); });
  post('/issues/share', 'issue', async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, sharedIssueRouteBodies.share);
    if (!ctx.issues) throw ctx.modules.offError('issues');
    // the local issue is read through the Issues board's own service; what goes into the project is its record's fields
    const local = ctx.issues.get(b.localProjectId, b.issueId);
    const status: IssueStatus = (OPEN_STATUSES as readonly IssueStatus[]).includes(local.status) ? local.status : 'backlog';
    return changed(await ask(s, 'issue.create', {
      projectId, scopeId: b.scopeId, status, title: local.title.slice(0, 300), description: local.description.slice(0, 20_000), type: local.type, priority: local.priority,
      criteria: local.details.acceptance.slice(0, 32).map((x) => x.slice(0, 500)).filter((x) => x.trim().length > 0), owners: [], dependsOn: [], links: [], policy: b.policy,
      local: { projectId: b.localProjectId, issueId: b.issueId }, ...(b.requestKey ? { requestKey: b.requestKey } : {}),
    }));
  });
  read('/issues/:iss', async (s, c) => (await ask(s, 'issue.get', { projectId: projectOf(c), issueId: issueOf(c) })).issue);
  post('/issues/:iss/update', 'issue', async (s, c) => { const projectId = projectOf(c), issueId = issueOf(c); const b = await body(c, sharedIssueRouteBodies.update); return changed(await ask(s, 'issue.update', { projectId, issueId, ...b })); });
  post('/issues/:iss/transition', 'issue', async (s, c) => { const projectId = projectOf(c), issueId = issueOf(c); const b = await body(c, sharedIssueRouteBodies.transition); return changed(await ask(s, 'issue.transition', { projectId, issueId, ...b })); });
  post('/issues/:iss/attempts', 'issue', async (s, c) => { const projectId = projectOf(c), issueId = issueOf(c); const b = await body(c, sharedIssueRouteBodies.attempt); return changed(await ask(s, 'issue.attempt', { projectId, issueId, ...b })); });
  post('/issues/:iss/fix', 'issue', async (s, c) => { const projectId = projectOf(c), issueId = issueOf(c); const b = await body(c, sharedIssueRouteBodies.fix); return changed(await ask(s, 'issue.fix', { projectId, issueId, ...b })); });
  post('/issues/:iss/verify', 'issue', async (s, c) => { const projectId = projectOf(c), issueId = issueOf(c); const b = await body(c, sharedIssueRouteBodies.verify); return changed(await ask(s, 'issue.verify', { projectId, issueId, ...b })); });

  // ---------------------------------------------------------------- evidence
  read('/evidence', async (s, c) => {
    const raw = c.req.query('issue');
    if (raw !== undefined && raw !== '' && !RECORD_ID_RE.test(raw)) throw new WorkRouteError('issue is an issue\'s id.', 'BAD_REQUEST', 400);
    const r = await ask(s, 'evidence.list', { projectId: projectOf(c), issueId: raw || undefined, after: cursorQuery(c, 'after'), limit: limitQuery(c) });
    return { evidence: r.evidence, total: r.total, next: r.next };
  });
  post('/evidence', 'issue', async (s, c) => { const projectId = projectOf(c); const b = await body(c, sharedIssueRouteBodies.evidence); return changed(await ask(s, 'evidence.record', { projectId, ...b })); });
  read('/evidence/:ev', async (s, c) => (await ask(s, 'evidence.get', { projectId: projectOf(c), evidenceId: evidenceOf(c) })).evidence);
}
