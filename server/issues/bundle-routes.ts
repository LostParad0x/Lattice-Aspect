import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { sameKey } from '../lib/page-key.js';
import { disposition } from '../attachments/routes.js';
import type { ModuleApi } from '../modules/registry.js';
import type { IssueService } from './service.js';
import { requestActor } from './routes.js';
import { notesFor } from './notes.js';
import { bundlesFor } from './bundle.js';
import { BUNDLE_LIMITS, bundleSelectionSchema, importApplySchema, importPreviewSchema } from '../../shared/issue-bundle.js';
import { NOTES_LIMITS } from '../../shared/release-notes.js';

/**
 * Package F's routes (2026-11-19; docs/issues/notes/F.md), registered by the `issues` module beside A1's, so with the module
 * off each answers 404 MODULE_OFF. Reads hold the page key (the app's guard); every change, and every POST, also needs the
 * app's own Origin and this start's approval token, as A1's changes do. The actor comes from the listener, never a body.
 *
 *   GET  /issues/projects/:projectId/notes/draft?builds=B1,B2            a draft from a build selection (nothing saved)
 *   GET  /issues/projects/:projectId/releases/:releaseId/notes/draft     the release's draft, refreshed from its builds
 *   POST /issues/projects/:projectId/releases/:releaseId/notes/draft     save an edited draft { expectedRevision, intro?, items }
 *   GET  /issues/projects/:projectId/releases/:releaseId/notes           ?format=md|txt|json&revision=N&download=1
 *   GET  /issues/projects/:projectId/versions/:versionId/notes/preview   ?format=json|md|txt: a planning preview
 *   POST /issues/projects/:projectId/bundle/preview                      what an export would hold, and its size
 *   POST /issues/projects/:projectId/bundle                              the bundle (application/zip, a download)
 *   POST /issues/projects/:projectId/import/preview                      { text, reconcile? }: every change, nothing applied
 *   POST /issues/projects/:projectId/import/apply                        { text, decisions }: only accepted, valid results
 *
 * Finalizing is A1's own route (POST .../releases/:releaseId/finalize, owner only). Nothing here sends, posts or publishes.
 */
const ID = /^[A-Za-z0-9_-]{1,160}$/;
const REF = /^[A-Za-z0-9_.:-]{1,160}$/;
const draftSaveSchema = z.object({
  expectedRevision: z.number().int().min(1),
  intro: z.string().max(NOTES_LIMITS.intro).optional(),
  items: z.array(z.object({ issueId: z.string().regex(ID), included: z.boolean().optional(), text: z.string().max(NOTES_LIMITS.text).nullable().optional() }).strict()).max(NOTES_LIMITS.items).default([]),
}).strict();

export function registerIssueBundleRoutes(api: ModuleApi, ctx: AppContext): void {
  const svc = (): IssueService => { if (!ctx.issues) throw coded('Issues and Releases is not running in this service.', 'UNAVAILABLE'); return ctx.issues; };
  const approved = (c: Context) => {
    if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
  };
  const wrap = (fn: (c: Context) => unknown, opts: { change?: boolean } = {}) => async (c: Context) => {
    try { if (opts.change) approved(c); return c.json((await fn(c)) as object, 200); } catch (error) { return fail(c, error); }
  };
  const p = (c: Context, name: string, re = ID) => { const v = c.req.param(name) ?? ''; if (!re.test(v)) throw coded('Not found.', 'NOT_FOUND'); return v; };
  const pid = (c: Context) => p(c, 'projectId');
  const format = (c: Context, allowed: readonly string[], fallback: string) => { const f = c.req.query('format') ?? fallback; if (!allowed.includes(f)) throw coded(`Ask for format ${allowed.join(', ')}.`, 'BAD_REQUEST'); return f; };
  /** Text as a download (attachment, a safe file name) or as text to copy; never shown as a page. */
  const textOut = (c: Context, text: string, fmt: 'md' | 'txt', fileName: string) => {
    c.header('Content-Type', `${fmt === 'md' ? 'text/markdown' : 'text/plain'}; charset=utf-8`);
    c.header('Content-Disposition', disposition(c.req.query('download') === '1' ? 'attachment' : 'inline', fileName));
    c.header('Content-Security-Policy', "default-src 'none'; sandbox");
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Cache-Control', 'no-store');
    return c.body(text);
  };
  const limit = bodyLimit({ maxSize: BUNDLE_LIMITS.resultBytes + 64 * 1024, onError: (c) => c.json({ error: `A result file is at most ${BUNDLE_LIMITS.resultBytes / 1024 / 1024} MB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  api.use('/issues/projects/:projectId/import/*', limit);
  const small = bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: 'That selection is too large.', code: 'TOO_LARGE' }, 413) });
  api.use('/issues/projects/:projectId/bundle', small);
  api.use('/issues/projects/:projectId/bundle/*', small);

  // ---------------------------------------------------------------- release notes

  api.get('/issues/projects/:projectId/notes/draft', wrap((c) => {
    const refs = (c.req.query('builds') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (refs.some((r) => !REF.test(r))) throw coded('Not a build.', 'BAD_REQUEST');
    return { doc: notesFor(svc()).draftForBuilds(pid(c), refs) };
  }));
  api.get('/issues/projects/:projectId/releases/:releaseId/notes/draft', wrap((c) => ({ ...notesFor(svc()).draftForRelease(pid(c), p(c, 'releaseId')), revisions: notesFor(svc()).revisions(pid(c), p(c, 'releaseId')) })));
  api.post('/issues/projects/:projectId/releases/:releaseId/notes/draft', wrap(async (c) => {
    const input = await body(c, draftSaveSchema);
    const view = notesFor(svc()).saveDraft(pid(c), p(c, 'releaseId'), { expectedRevision: input.expectedRevision, items: input.items, ...(input.intro !== undefined ? { intro: input.intro } : {}) }, requestActor(c));
    return { ...view, revisions: notesFor(svc()).revisions(pid(c), p(c, 'releaseId')) };
  }, { change: true }));
  api.get('/issues/projects/:projectId/releases/:releaseId/notes', async (c) => {
    try {
      const fmt = format(c, ['md', 'txt', 'json'], 'md');
      if (fmt === 'json') return c.json({ revisions: notesFor(svc()).revisions(pid(c), p(c, 'releaseId')) });
      const raw = c.req.query('revision');
      if (raw !== undefined && !/^\d{1,7}$/.test(raw)) throw coded('Not a notes revision.', 'BAD_REQUEST');
      const out = notesFor(svc()).render(pid(c), p(c, 'releaseId'), { format: fmt as 'md' | 'txt', ...(raw !== undefined ? { revision: Number(raw) } : {}) });
      return textOut(c, out.text, fmt as 'md' | 'txt', out.fileName);
    } catch (error) { return fail(c, error); }
  });
  api.get('/issues/projects/:projectId/versions/:versionId/notes/preview', async (c) => {
    try {
      const fmt = format(c, ['json', 'md', 'txt'], 'json');
      const out = notesFor(svc()).preview(pid(c), p(c, 'versionId'));
      if (fmt === 'json') return c.json(out);
      return textOut(c, fmt === 'md' ? out.markdown : out.text, fmt as 'md' | 'txt', fmt === 'md' ? out.fileName : out.fileName.replace(/\.md$/, '.txt'));
    } catch (error) { return fail(c, error); }
  });

  // ---------------------------------------------------------------- export

  api.post('/issues/projects/:projectId/bundle/preview', wrap(async (c) => bundlesFor(svc()).sizeSummary(pid(c), await body(c, bundleSelectionSchema), requestActor(c)), { change: true }));
  api.post('/issues/projects/:projectId/bundle', async (c) => {
    try {
      approved(c);
      const out = bundlesFor(svc()).export(pid(c), await body(c, bundleSelectionSchema), requestActor(c));
      c.header('Content-Type', 'application/zip');
      c.header('Content-Disposition', disposition('attachment', out.fileName));
      c.header('Content-Length', String(out.bytes.length));
      c.header('X-Bundle-Id', out.bundleId);
      c.header('Cache-Control', 'no-store');
      return c.body(new Uint8Array(out.bytes));
    } catch (error) { return fail(c, error); }
  });

  // ---------------------------------------------------------------- import

  api.post('/issues/projects/:projectId/import/preview', wrap(async (c) => { const input = await body(c, importPreviewSchema); return bundlesFor(svc()).previewImport(pid(c), input.text, input.reconcile, requestActor(c)); }, { change: true }));
  api.post('/issues/projects/:projectId/import/apply', wrap(async (c) => { const input = await body(c, importApplySchema); return bundlesFor(svc()).applyImport(pid(c), input.text, input.decisions, requestActor(c)); }, { change: true }));
}
