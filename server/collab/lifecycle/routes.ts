import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { SHARED_PROJECT_ID_RE, TOKEN_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError, type CollabBody, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import {
  BACKUP_ID_RE, EXPORT_ID_RE, LIFECYCLE_BODY_MAX, LIFECYCLE_UPLOAD_MAX, backupPassphraseSchema, lifecycleRouteBodies,
  type CollabLifecycleCode, type LifecycleOp,
} from '../../../shared/collab/lifecycle.js';
import type { CollabService } from '../service.js';
import { backupFile, exportFile, incomingFile, newId, writeWhole } from './files.js';

/**
 * Package 7B's routes, registered by the collaboration module beside 2E's and 3B's, only while the module is on (off, each
 * answers 404 MODULE_OFF from the module registry). All under /api/collab/projects/:id/lifecycle:
 *
 *   GET  lifecycle/admin                    members and devices, roles, offered agents, effective grants, connection, storage,
 *                                           retention, active runs and standbys (seams), backups
 *   GET  lifecycle/audit?after=&limit=      the history this person may see
 *   GET  lifecycle/access?scope=|resource=  who can access a scope or resource this person holds
 *   GET  lifecycle/ownership                owners, a pending transfer, how ownership changed hands (separate from hosting)
 *   GET  lifecycle/retention                the policy, the last run, where this device stands offline
 *   GET  lifecycle/backups                  this device's backups of the project
 *   GET  lifecycle/backups/:backup          one backup file (encrypted), to save
 *   GET  lifecycle/exports/:export          one export file (plain JSON), to save
 *   POST lifecycle/leave-session            away from the live session; membership kept
 *   POST lifecycle/leave                    leave the project (drafts kept first when asked)
 *   POST lifecycle/stop-hosting             make unavailable (members told first) or archive; moving hosting is Move hosting's
 *   POST lifecycle/resume-hosting           say the project is available again (after it was opened again)
 *   POST lifecycle/ownership/offer|accept|cancel
 *   POST lifecycle/archive, lifecycle/restore
 *   POST lifecycle/delete                   an owner's, naming the project, with retention and an optional export first
 *   POST lifecycle/remove-copy              this device's copy only (drafts kept first when asked)
 *   POST lifecycle/backups                  make a backup with a passphrase
 *   POST lifecycle/restore-backup           a backup file as the body, its passphrase in `x-lattice-passphrase`
 *   POST lifecycle/export                   write an export
 *   POST lifecycle/import                   an export file as the body: checked, kept as an inert record
 *   POST lifecycle/retention, lifecycle/retention/run
 *
 * Reads need the page key, as every read. Every change needs the page key (checked before any route runs), this start's
 * approval token and the app's Origin, checked here before the body is read. Lifecycle changes are the PC's only: through
 * the remote door every change and both file downloads answer 403 (a paired device reads the views). JSON bodies are at
 * most LIFECYCLE_BODY_MAX; an uploaded file at most LIFECYCLE_UPLOAD_MAX, kept under the data folder by an id this route
 * makes and handed to the engine by that id: nothing the page sends becomes a path.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'A project\'s lifecycle, backups and exports change only in Lattice Aspect on the PC.';
const BASE = '/collab/projects/:id/lifecycle';

export class LifecycleRouteError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 502 | 503 | 504;
  readonly extra: Record<string, unknown>;
  constructor(message: string, code: string, status: LifecycleRouteError['status'], extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'LifecycleRouteError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

const REFUSAL: Record<CollabLifecycleCode, [string, LifecycleRouteError['status']]> = {
  'no-identity': ['IDENTITY_NEEDED', 409], 'not-open': ['NOT_OPEN', 409], 'not-found': ['NOT_FOUND', 404], 'wrong-role': ['WRONG_ROLE', 409], 'not-allowed': ['NOT_ALLOWED', 403],
  'confirm-required': ['CONFIRM_REQUIRED', 400], 'has-members': ['HAS_MEMBERS', 409], 'devices-stranded': ['DEVICES_STRANDED', 409], 'move-hosting': ['MOVE_HOSTING', 409],
  'read-only': ['READ_ONLY', 403], 'key-reused': ['KEY_REUSED', 409], 'in-doubt': ['IN_DOUBT', 409], invalid: ['BAD_REQUEST', 400], 'too-large': ['TOO_LARGE', 413],
  'wrong-passphrase': ['WRONG_PASSPHRASE', 400], tampered: ['BACKUP_DAMAGED', 400], 'not-a-backup': ['NOT_A_BACKUP', 400], unsupported: ['TOO_NEW', 400], inconsistent: ['INCONSISTENT', 400],
  exists: ['EXISTS', 409], 'bad-path': ['BAD_PATH', 400], 'bad-hash': ['BAD_HASH', 400], 'bad-lineage': ['BAD_LINEAGE', 400], 'not-an-export': ['NOT_AN_EXPORT', 400],
  rejected: ['REJECTED', 409], limit: ['LIMIT', 429], failed: ['ENGINE_FAILED', 502],
};
/** What the host's refusal of a change becomes (the core's reject codes). */
const REJECTED: Record<string, [string, LifecycleRouteError['status'], string]> = {
  'not-allowed': ['NOT_ALLOWED', 403, 'The host did not allow this.'],
  'last-owner': ['LAST_OWNER', 409, 'You are the last owner: hand ownership on first, or leave with the project archived or deleted.'],
  'project-closed': ['PROJECT_CLOSED', 409, 'The project is archived or deleted, so it takes no changes.'],
  'no-change': ['NO_CHANGE', 409, 'It is already that way.'],
  'no-transfer': ['NO_TRANSFER', 409, 'There is no ownership transfer of yours to act on.'],
  'unknown-member': ['NOT_FOUND', 404, 'That person is not a member of this project.'],
  'invalid-payload': ['BAD_REQUEST', 400, 'The host found the details not valid.'],
};

function answer(c: Context, error: unknown) {
  if (error instanceof LifecycleRouteError) return c.json({ error: error.message, code: error.code, ...error.extra }, error.status);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Try again with the same request key.', code: 'ENGINE_TIMEOUT' }, 504);
    if (error.code === 'BAD_REQUEST') return c.json({ error: 'The engine found the request not valid.', code: 'BAD_REQUEST' }, 400);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const projectOf = (c: Context) => {
  const v = c.req.param('id') ?? '';
  if (!SHARED_PROJECT_ID_RE.test(v)) throw new LifecycleRouteError('That is not a shared project\'s id.', 'BAD_REQUEST', 400);
  return v as CollabBody<'lifecycle.admin'>['projectId'];
};
const idParam = (c: Context, name: string, re: RegExp, what: string) => {
  const v = c.req.param(name) ?? '';
  if (!re.test(v)) throw new LifecycleRouteError(`That is not ${what}.`, 'BAD_REQUEST', 400);
  return v;
};
const tokenQuery = (c: Context, name: string): string | undefined => {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  if (!TOKEN_RE.test(raw)) throw new LifecycleRouteError(`${name} is an id.`, 'BAD_REQUEST', 400);
  return raw;
};
const numberQuery = (c: Context, name: string, max: number): number | undefined => {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d{1,15}$/.test(raw) || Number(raw) > max) throw new LifecycleRouteError(`${name} is a whole number up to ${max}.`, 'BAD_REQUEST', 400);
  return Number(raw);
};

export function registerLifecycleRoutes(api: Hono, ctx: AppContext): void {
  const service = (): CollabService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    return ctx.collab;
  };
  const ask = async <O extends LifecycleOp>(s: CollabService, op: O, b: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> => {
    const r = await s.supervisor.request(op as CollabOp & O, b) as { ok?: boolean; code?: CollabLifecycleCode; message?: string; otherMembers?: number; devices?: string[] };
    if (r.ok === false) {
      const [code, status] = REFUSAL[r.code ?? 'failed'] ?? REFUSAL.failed;
      throw new LifecycleRouteError(r.message || 'The engine could not do that.', code, status, { ...(r.otherMembers !== undefined ? { otherMembers: r.otherMembers } : {}), ...(r.devices ? { devices: r.devices } : {}) });
    }
    return r as Extract<CollabResult<O>, { ok: true }>;
  };
  /** A change the host refused, once known, answers with its own status. */
  const changed = <T extends { durability: string; code: string | null }>(r: T): T => {
    if (r.durability !== 'rejected') return r;
    const [code, status, text] = REJECTED[r.code ?? ''] ?? ['REJECTED', 409, 'The host did not accept this.'];
    throw new LifecycleRouteError(text, code, status);
  };
  const pcOnly = (c: Context) => {
    if (c.get('listener')?.door) throw coded(DOOR_TEXT, 'FORBIDDEN');
  };
  const approved = (c: Context) => {
    if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
    pcOnly(c);
  };

  const small = bodyLimit({ maxSize: LIFECYCLE_BODY_MAX, onError: (c) => c.json({ error: `A lifecycle request is at most ${LIFECYCLE_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const large = bodyLimit({ maxSize: LIFECYCLE_UPLOAD_MAX, onError: (c) => c.json({ error: `A file is at most ${LIFECYCLE_UPLOAD_MAX / (1024 * 1024)} MiB. Nothing was kept.`, code: 'TOO_LARGE' }, 413) });
  const read = (route: string, fn: (s: CollabService, c: Context) => unknown) => api.get(`${BASE}${route}`, async (c) => {
    try { return c.json(await fn(service(), c)); } catch (error) { return answer(c, error); }
  });
  const post = (route: string, fn: (s: CollabService, c: Context) => unknown) => api.post(`${BASE}${route}`, small, async (c) => {
    try { const s = service(); approved(c); return c.json(await fn(s, c)); } catch (error) { return answer(c, error); }
  });
  /** A file to save: PC only, from the folder this package keeps, by an id that matched its pattern. */
  const download = (route: string, fileOf: (c: Context, projectId: string) => { file: string; name: string; type: string }) => api.get(`${BASE}${route}`, async (c) => {
    try {
      service();
      pcOnly(c);
      const projectId = projectOf(c);
      const { file, name, type } = fileOf(c, projectId);
      let bytes: Buffer;
      try { bytes = fs.readFileSync(file); } catch { throw new LifecycleRouteError('There is no such file on this device.', 'NOT_FOUND', 404); }
      return c.body(new Uint8Array(bytes), 200, { 'content-type': type, 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' });
    } catch (error) { return answer(c, error); }
  });
  /** A file the page sends (a backup to restore, an export to import), kept under an id this route makes. */
  const upload = (route: string, fn: (s: CollabService, c: Context, incomingId: string) => Promise<unknown>) => api.post(`${BASE}${route}`, large, async (c) => {
    let kept: string | null = null;
    try {
      const s = service();
      approved(c);
      projectOf(c);
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      if (bytes.byteLength === 0) throw new LifecycleRouteError('The request has no file in it.', 'BAD_REQUEST', 400);
      const incomingId = newId('in');
      kept = incomingFile(path.join(ctx.config.dataDir, 'collab'), incomingId);
      writeWhole(kept, bytes);
      return c.json(await fn(s, c, incomingId));
    } catch (error) {
      return answer(c, error);
    } finally {
      // the engine removes what it read; anything left (a refusal before it read) goes here
      if (kept) { try { fs.rmSync(kept, { force: true }); } catch { /* left for the next run */ } }
    }
  });
  const root = () => path.join(ctx.config.dataDir, 'collab');

  read('/admin', async (s, c) => (await ask(s, 'lifecycle.admin', { projectId: projectOf(c) })).admin);
  read('/audit', async (s, c) => { const r = await ask(s, 'lifecycle.audit', { projectId: projectOf(c), after: numberQuery(c, 'after', Number.MAX_SAFE_INTEGER), limit: numberQuery(c, 'limit', 200) || undefined }); return { entries: r.entries, next: r.next }; });
  read('/access', async (s, c) => {
    const scopeId = tokenQuery(c, 'scope'), resourceId = tokenQuery(c, 'resource');
    if ((scopeId === undefined) === (resourceId === undefined)) throw new LifecycleRouteError('Name a scope or a resource, not both.', 'BAD_REQUEST', 400);
    return (await ask(s, 'lifecycle.access', { projectId: projectOf(c), ...(scopeId ? { scopeId } : {}), ...(resourceId ? { resourceId } : {}) })).access;
  });
  read('/ownership', async (s, c) => { const { ok: _ok, ...rest } = await ask(s, 'lifecycle.ownership', { projectId: projectOf(c) }); return rest; });
  read('/retention', async (s, c) => { const { ok: _ok, ...rest } = await ask(s, 'lifecycle.retention', { projectId: projectOf(c) }); return rest; });
  read('/backups', async (s, c) => ({ backups: (await ask(s, 'lifecycle.backup.list', { projectId: projectOf(c) })).backups }));
  download('/backups/:backup', (c, projectId) => { const id = idParam(c, 'backup', BACKUP_ID_RE, 'a backup\'s id'); return { file: backupFile(root(), projectId, id), name: `lattice-aspect-project-${id.slice(3, 15)}.lattice-backup`, type: 'application/octet-stream' }; });
  download('/exports/:export', (c, projectId) => { const id = idParam(c, 'export', EXPORT_ID_RE, 'an export\'s id'); return { file: exportFile(root(), projectId, id), name: `lattice-aspect-export-${id.slice(3, 15)}.json`, type: 'application/json' }; });

  post('/leave-session', async (s, c) => { const projectId = projectOf(c); await body(c, lifecycleRouteBodies.empty); const { ok: _ok, ...rest } = await ask(s, 'lifecycle.session.leave', { projectId }); return rest; });
  post('/leave', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.leave); return changed(await ask(s, 'lifecycle.leave', { projectId, ...b })); });
  post('/stop-hosting', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.stopHosting); return changed(await ask(s, 'lifecycle.hosting.stop', { projectId, ...b })); });
  post('/resume-hosting', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.keyed); return changed(await ask(s, 'lifecycle.hosting.resume', { projectId, ...b })); });
  post('/ownership/offer', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.offer); return changed(await ask(s, 'lifecycle.ownership.offer', { projectId, ...b })); });
  post('/ownership/accept', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.keyed); return changed(await ask(s, 'lifecycle.ownership.accept', { projectId, ...b })); });
  post('/ownership/cancel', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.keyed); return changed(await ask(s, 'lifecycle.ownership.cancel', { projectId, ...b })); });
  post('/archive', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.note); return changed(await ask(s, 'lifecycle.archive', { projectId, ...b })); });
  post('/restore', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.note); return changed(await ask(s, 'lifecycle.restore', { projectId, ...b })); });
  post('/delete', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.delete); return changed(await ask(s, 'lifecycle.delete', { projectId, ...b })); });
  post('/remove-copy', async (s, c) => {
    const projectId = projectOf(c);
    const b = await body(c, lifecycleRouteBodies.remove);
    // the body repeats the project's id: the confirmation that this device's copy, and only it, is meant
    const { ok: _ok, ...rest } = await ask(s, 'lifecycle.copy.remove', { projectId, confirm: b.projectId, keepDrafts: b.keepDrafts, ...(b.strand ? { strand: b.strand } : {}) });
    return rest;
  });
  post('/backups', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.backup); return (await ask(s, 'lifecycle.backup.create', { projectId, passphrase: b.passphrase })).backup; });
  upload('/restore-backup', async (s, c, incomingId) => {
    const passphrase = backupPassphraseSchema.safeParse(c.req.header('x-lattice-passphrase') ?? '');
    if (!passphrase.success) throw new LifecycleRouteError('A backup\'s passphrase is 12 to 1024 characters, in the x-lattice-passphrase header.', 'BAD_REQUEST', 400);
    const { ok: _ok, ...rest } = await ask(s, 'lifecycle.backup.restore', { projectId: projectOf(c), incomingId, passphrase: passphrase.data });
    return rest;
  });
  post('/export', async (s, c) => { const projectId = projectOf(c); await body(c, lifecycleRouteBodies.empty); return (await ask(s, 'lifecycle.export', { projectId })).export; });
  upload('/import', async (s, c, incomingId) => (await ask(s, 'lifecycle.import', { projectId: projectOf(c), incomingId })).import);
  post('/retention', async (s, c) => { const projectId = projectOf(c); const b = await body(c, lifecycleRouteBodies.retention); return changed(await ask(s, 'lifecycle.retention.set', { projectId, ...b })); });
  post('/retention/run', async (s, c) => { const projectId = projectOf(c); await body(c, lifecycleRouteBodies.empty); return (await ask(s, 'lifecycle.retention.run', { projectId })).report; });
}
