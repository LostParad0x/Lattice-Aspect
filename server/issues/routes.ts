import fs from 'node:fs';
import type { Context } from 'hono';
import type { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { sameKey } from '../lib/page-key.js';
import { ownerLabel } from '../lib/owner.js';
import { deviceActor } from '../remote/devices.js';
import { disposition } from '../attachments/routes.js';
import type { ModuleApi } from '../modules/registry.js';
import type { IssueService } from './service.js';
import {
  ISSUE_PRIORITIES, ISSUE_STATUSES, ISSUE_TYPES, attemptSourceSchema, attemptStartSchema, evidenceAttachmentSchema, evidenceRemoveSchema,
  evidenceTextSchema, expectedRevisionSchema, fixReportSchema, issueCreateSchema, issueLinkSchema, issueTransitionSchema, issueUpdateSchema, manualBuildSchema,
  manualObservationSchema, manualReceiptSchema, membershipCorrectionSchema, projectArchiveSchema, projectSettingsSchema, releaseCreateSchema,
  releaseEventSchema, releaseFinalizeSchema, releaseUpdateSchema, verificationInputSchema, versionCreateSchema, versionMoveSchema,
  versionUpdateSchema, workCreateSchema, workPreviewSchema,
  type IssueActor, type IssuePriority, type IssueQuery, type IssueStatus, type IssueType,
} from '../../shared/issues.js';

/**
 * The routes of Issues and Releases (2026-11-19; docs/issues/notes/A1.md "Routes"), registered by the `issues` module, so
 * with the module off every one answers 404 MODULE_OFF and nothing here runs. Reads and changes sit behind the app's
 * guards (app.ts originGuard: the page key on the local listener, a paired device through the remote door), and every
 * change also needs the app's own Origin and this start's approval token, as attachments and the managed routes do.
 *
 * The actor is built here from the request, never read from a body: the owner through the app's page, or the owner
 * through a paired device (its name kept) when the request came through the remote door. No route reaches the restricted
 * ingestion methods, so no request can produce an observed check, an observed build's contents, an observed install or an
 * observed running state; manual recording is labelled by provenance.
 */

const ID = /^[A-Za-z0-9_-]{1,160}$/;
const REF = /^[A-Za-z0-9_.:-]{1,160}$/;
const list = <T extends string>(raw: string | undefined, allowed: readonly T[]): T[] | undefined => {
  if (!raw) return undefined;
  const out = raw.split(',').map((s) => s.trim()).filter((s): s is T => (allowed as readonly string[]).includes(s));
  return out.length ? out : undefined;
};

/** Who is acting, from the listener the request came in on (set by that listener's app, never from a header). */
export function requestActor(c: Context): IssueActor {
  const l = c.get('listener');
  if (l?.door && l.device) return { kind: 'owner', id: `device:${l.device.id}`, label: deviceActor({ name: l.device.name }).name, via: 'remote' };
  return { kind: 'owner', id: 'owner', label: ownerLabel(), via: 'page' };
}

export function registerIssueRoutes(api: ModuleApi, ctx: AppContext): void {
  const svc = (): IssueService => { if (!ctx.issues) throw coded('Issues and Releases is not running in this service.', 'UNAVAILABLE'); return ctx.issues; };
  const approved = (c: Context) => {
    if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
  };
  const wrap = (fn: (c: Context) => unknown, opts: { change?: boolean; status?: number } = {}) => async (c: Context) => {
    try {
      if (opts.change) approved(c);
      const out = await fn(c);
      return c.json(out as object, (opts.status ?? 200) as 200);
    } catch (error) { return fail(c, error); }
  };
  const p = (c: Context, name: string, re = ID) => { const v = c.req.param(name) ?? ''; if (!re.test(v)) throw coded('Not found.', 'NOT_FOUND'); return v; };
  const pid = (c: Context) => p(c, 'projectId');
  const iid = (c: Context) => p(c, 'issueId');
  const json = <S extends z.ZodTypeAny>(c: Context, schema: S) => body(c, schema);
  const detail = (projectId: string, id: string) => svc().detail(projectId, id);
  /** A page of a long list (G1): ?cursor= (an offset a previous page gave) and ?limit=, bounded by the service. */
  const page = (c: Context) => {
    const cursor = c.req.query('cursor'), limit = c.req.query('limit');
    if ((cursor !== undefined && !/^\d{1,7}$/.test(cursor)) || (limit !== undefined && !/^\d{1,4}$/.test(limit))) throw coded('Not a page: cursor and limit are whole numbers.', 'BAD_REQUEST');
    return { ...(cursor ? { cursor } : {}), ...(limit ? { limit: Number(limit) } : {}) };
  };

  // ---------------------------------------------------------------- project-scoped (registered first: their paths are more specific)

  api.get('/issues/projects', wrap(() => ({ projects: svc().projects() })));
  // the count cards (2026-11-20): each registered project's figures from its index, or one project's (?projectId=)
  api.get('/issues/counts', wrap((c) => svc().counts(c.req.query('projectId') || undefined)));
  api.post('/issues/projects/:projectId/settings', wrap(async (c) => ({ meta: svc().setPrefix(pid(c), await json(c, projectSettingsSchema), requestActor(c)) }), { change: true }));
  api.post('/issues/projects/:projectId/archive', wrap(async (c) => ({ meta: svc().archiveProject(pid(c), (await json(c, projectArchiveSchema)).reason, requestActor(c)) }), { change: true }));
  api.get('/issues/projects/:projectId/activity', wrap((c) => svc().activity(pid(c), { ...(c.req.query('before') ? { before: c.req.query('before')! } : {}), ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) || 50 } : {}) })));

  api.get('/issues/projects/:projectId/versions', wrap((c) => ({ versions: svc().versions(pid(c)) })));
  api.post('/issues/projects/:projectId/versions', wrap(async (c) => svc().createVersion(pid(c), await json(c, versionCreateSchema), requestActor(c)), { change: true, status: 201 }));
  api.get('/issues/projects/:projectId/versions/:versionId', wrap((c) => svc().versionView(pid(c), p(c, 'versionId'))));
  api.patch('/issues/projects/:projectId/versions/:versionId', wrap(async (c) => ({ version: svc().updateVersion(pid(c), p(c, 'versionId'), await json(c, versionUpdateSchema), requestActor(c)) }), { change: true }));
  api.post('/issues/projects/:projectId/versions/:versionId/move-unfinished', wrap(async (c) => svc().moveUnfinished(pid(c), p(c, 'versionId'), (await json(c, versionMoveSchema)).to, requestActor(c)), { change: true }));

  // G1: paged (newest first, 50 by default, at most 200 a page); before, every build came in one answer
  api.get('/issues/projects/:projectId/builds', wrap((c) => svc().buildsPage(pid(c), page(c))));
  api.post('/issues/projects/:projectId/builds', wrap(async (c) => svc().recordBuild(pid(c), await json(c, manualBuildSchema), requestActor(c)), { change: true, status: 201 }));
  api.get('/issues/projects/:projectId/builds/:buildRef', wrap((c) => ({ build: svc().build(pid(c), p(c, 'buildRef', REF)) })));
  api.post('/issues/projects/:projectId/builds/:buildRef/reconcile', wrap(async (c) => ({ build: svc().reconcileBuild(pid(c), p(c, 'buildRef', REF), await json(c, membershipCorrectionSchema), requestActor(c)) }), { change: true }));

  api.get('/issues/projects/:projectId/releases', wrap((c) => ({ releases: svc().listReleases(pid(c)) })));
  api.post('/issues/projects/:projectId/releases', wrap(async (c) => svc().createRelease(pid(c), await json(c, releaseCreateSchema), requestActor(c)), { change: true, status: 201 }));
  api.patch('/issues/projects/:projectId/releases/:releaseId', wrap(async (c) => ({ release: svc().updateRelease(pid(c), p(c, 'releaseId'), await json(c, releaseUpdateSchema), requestActor(c)) }), { change: true }));
  api.post('/issues/projects/:projectId/releases/:releaseId/finalize', wrap(async (c) => ({ release: svc().finalizeRelease(pid(c), p(c, 'releaseId'), (await json(c, releaseFinalizeSchema)).expectedRevision, requestActor(c)) }), { change: true }));
  api.post('/issues/projects/:projectId/releases/:releaseId/events', wrap(async (c) => svc().recordReleaseEvent(pid(c), p(c, 'releaseId'), await json(c, releaseEventSchema), requestActor(c)), { change: true }));

  api.get('/issues/projects/:projectId/runtime', wrap((c) => svc().runtime(pid(c))));
  api.get('/issues/projects/:projectId/receipts', wrap((c) => svc().runtimePage(pid(c), 'receipts', page(c))));
  api.get('/issues/projects/:projectId/observations', wrap((c) => svc().runtimePage(pid(c), 'observations', page(c))));
  api.post('/issues/projects/:projectId/receipts', wrap(async (c) => svc().recordReceipt(pid(c), await json(c, manualReceiptSchema), requestActor(c)), { change: true, status: 201 }));
  api.post('/issues/projects/:projectId/observations', wrap(async (c) => svc().recordObservation(pid(c), await json(c, manualObservationSchema), requestActor(c)), { change: true, status: 201 }));

  api.get('/issues/by-key/:key', wrap((c) => { const issue = svc().resolveKey(p(c, 'key', /^[A-Za-z][A-Za-z0-9]{1,7}-\d{1,7}$/), c.req.query('projectId') || undefined); return detail(issue.projectId, issue.id); }));

  // ---------------------------------------------------------------- issues

  api.get('/issues', wrap((c) => {
    const q: IssueQuery = {
      ...(c.req.query('projectId') ? { projectId: c.req.query('projectId')! } : {}),
      ...((s) => (s ? { status: s } : {}))(list<IssueStatus>(c.req.query('status'), ISSUE_STATUSES)),
      ...((s) => (s ? { type: s } : {}))(list<IssueType>(c.req.query('type'), ISSUE_TYPES)),
      ...((s) => (s ? { priority: s } : {}))(list<IssuePriority>(c.req.query('priority'), ISSUE_PRIORITIES)),
      ...(c.req.query('targetVersion') ? { targetVersionId: c.req.query('targetVersion')! } : {}),
      ...(c.req.query('team') ? { teamId: c.req.query('team')! } : {}),
      ...(c.req.query('owner') ? { owner: c.req.query('owner')!.slice(0, 60) } : {}),
      ...(c.req.query('q') ? { text: c.req.query('q')! } : {}),
      ...(c.req.query('archived') === '1' ? { includeArchived: true } : {}),
      ...(['updated', 'created', 'priority', 'number'].includes(c.req.query('sort') ?? '') ? { sort: c.req.query('sort') as IssueQuery['sort'] } : {}),
      ...(c.req.query('cursor') ? { cursor: c.req.query('cursor')! } : {}),
      ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) || undefined } : {}),
    };
    if (q.projectId && !ID.test(q.projectId)) throw coded('Not a project id.', 'BAD_REQUEST');
    return svc().list(q);
  }));
  api.post('/issues', wrap(async (c) => { const r = svc().create(await json(c, issueCreateSchema), requestActor(c)); return { detail: detail(r.issue.projectId, r.issue.id), replayed: r.replayed }; }, { change: true, status: 201 }));
  api.get('/issues/:projectId/:issueId', wrap((c) => detail(pid(c), iid(c))));
  api.patch('/issues/:projectId/:issueId', wrap(async (c) => { svc().update(pid(c), iid(c), await json(c, issueUpdateSchema), requestActor(c)); return detail(pid(c), iid(c)); }, { change: true }));
  api.post('/issues/:projectId/:issueId/transition', wrap(async (c) => { svc().transition(pid(c), iid(c), await json(c, issueTransitionSchema), requestActor(c)); return detail(pid(c), iid(c)); }, { change: true }));
  api.post('/issues/:projectId/:issueId/links', wrap(async (c) => { svc().link(pid(c), iid(c), await json(c, issueLinkSchema), requestActor(c)); return detail(pid(c), iid(c)); }, { change: true }));
  api.post('/issues/:projectId/:issueId/links/:linkId/remove', wrap(async (c) => { svc().unlink(pid(c), iid(c), p(c, 'linkId'), (await json(c, expectedRevisionSchema)).expectedRevision, requestActor(c)); return detail(pid(c), iid(c)); }, { change: true }));
  api.post('/issues/:projectId/:issueId/attempts', wrap(async (c) => { svc().startAttempt(pid(c), iid(c), await json(c, attemptStartSchema), requestActor(c)); return detail(pid(c), iid(c)); }, { change: true }));
  api.post('/issues/:projectId/:issueId/attempts/:attemptId/source', wrap(async (c) => { svc().setAttemptSource(pid(c), iid(c), p(c, 'attemptId'), await json(c, attemptSourceSchema), requestActor(c)); return detail(pid(c), iid(c)); }, { change: true }));
  api.post('/issues/:projectId/:issueId/report', wrap(async (c) => { const r = svc().reportFix(pid(c), iid(c), await json(c, fixReportSchema), requestActor(c)); return { detail: detail(pid(c), iid(c)), replayed: r.replayed }; }, { change: true }));
  api.post('/issues/:projectId/:issueId/verifications', wrap(async (c) => { const r = svc().recordVerification(pid(c), iid(c), await json(c, verificationInputSchema), requestActor(c)); return { detail: detail(pid(c), iid(c)), verification: r.verification, replayed: r.replayed }; }, { change: true }));
  api.post('/issues/:projectId/:issueId/integrations/sync', wrap((c) => { svc().syncIntegrations(pid(c), iid(c), requestActor(c)); return detail(pid(c), iid(c)); }, { change: true }));
  api.get('/issues/:projectId/:issueId/activity', wrap((c) => svc().activity(pid(c), { issueId: iid(c), ...(c.req.query('before') ? { before: c.req.query('before')! } : {}), ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) || 50 } : {}) })));
  api.get('/issues/:projectId/:issueId/brief', wrap((c) => ({ brief: svc().brief(pid(c), iid(c)) })));
  api.post('/issues/:projectId/:issueId/work/preview', wrap(async (c) => svc().workPreview(pid(c), iid(c), await json(c, workPreviewSchema)), { change: true }));
  api.post('/issues/:projectId/:issueId/work', wrap(async (c) => { const r = svc().workCreate(pid(c), iid(c), await json(c, workCreateSchema), requestActor(c)); return { detail: detail(pid(c), iid(c)), task: r.task, replayed: r.replayed }; }, { change: true, status: 201 }));

  // ---------------------------------------------------------------- evidence

  api.get('/issues/:projectId/:issueId/evidence', wrap((c) => ({ evidence: svc().listEvidence(pid(c), iid(c)) })));
  /** The raw file (application/octet-stream), its name in x-evidence-name (percent-encoded), the key in x-idempotency-key. */
  api.post('/issues/:projectId/:issueId/evidence', wrap(async (c) => {
    const name = c.req.header('x-evidence-name'), key = c.req.header('x-idempotency-key') ?? '', attemptId = c.req.header('x-attempt-id');
    if (!name?.trim()) throw coded('Name the file in x-evidence-name. Nothing was kept.', 'BAD_REQUEST');
    if (!/^[A-Za-z0-9:_.-]{8,120}$/.test(key)) throw coded('Give the upload a request key in x-idempotency-key (8 to 120 letters, digits or :_.-).', 'BAD_REQUEST');
    if (attemptId !== undefined && !ID.test(attemptId)) throw coded('Not an attempt id.', 'BAD_REQUEST');
    const type = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/octet-stream') throw coded('Send the file itself as application/octet-stream. Nothing was kept.', 'BAD_REQUEST');
    const length = c.req.header('content-length'), declared = length !== undefined && /^\d{1,15}$/.test(length) ? Number(length) : undefined;
    const r = await svc().addEvidenceUpload(pid(c), iid(c), { name, body: c.req.raw.body, ...(declared !== undefined ? { declared } : {}), idempotencyKey: key, ...(attemptId ? { attemptId } : {}) }, requestActor(c));
    return { evidence: r.evidence, revision: r.issue.revision, replayed: r.replayed };
  }, { change: true, status: 201 }));
  api.post('/issues/:projectId/:issueId/evidence/text', wrap(async (c) => { const r = svc().addEvidenceText(pid(c), iid(c), await json(c, evidenceTextSchema), requestActor(c)); return { evidence: r.evidence, revision: r.issue.revision, replayed: r.replayed }; }, { change: true, status: 201 }));
  api.post('/issues/:projectId/:issueId/evidence/attachment', wrap(async (c) => { const r = await svc().addEvidenceFromAttachment(pid(c), iid(c), await json(c, evidenceAttachmentSchema), requestActor(c)); return { evidence: r.evidence, revision: r.issue.revision, replayed: r.replayed }; }, { change: true, status: 201 }));
  api.get('/issues/:projectId/:issueId/evidence/:evidenceId/excerpt', wrap((c) => svc().evidenceExcerpt(pid(c), iid(c), p(c, 'evidenceId'), { offset: Number(c.req.query('offset')) || 0, ...(c.req.query('max') ? { max: Number(c.req.query('max')) || undefined } : {}) })));
  /** A download, authorized as reads are; the store's path never leaves the service, and only sniffed images show inline. */
  api.get('/issues/:projectId/:issueId/evidence/:evidenceId/file', (c) => {
    try {
      const f = svc().evidenceFile(pid(c), iid(c), p(c, 'evidenceId'));
      const inline = f.image && c.req.query('download') !== '1';
      c.header('Content-Type', f.image ? f.type : 'application/octet-stream');
      c.header('Content-Disposition', disposition(inline ? 'inline' : 'attachment', f.name));
      c.header('Content-Security-Policy', "default-src 'none'; sandbox");
      c.header('Content-Length', String(fs.statSync(f.file).size));
      return c.body(fs.readFileSync(f.file));
    } catch (error) { return fail(c, error); }
  });
  api.post('/issues/:projectId/:issueId/evidence/:evidenceId/remove', wrap(async (c) => { svc().removeEvidence(pid(c), iid(c), p(c, 'evidenceId'), (await json(c, evidenceRemoveSchema)).reason, requestActor(c)); return detail(pid(c), iid(c)); }, { change: true }));
}
